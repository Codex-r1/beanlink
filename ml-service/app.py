import os
import itertools
import joblib
import numpy as np
import pandas as pd
import shap
from flask import Flask, jsonify, request
from flask_cors import CORS
from dotenv import load_dotenv

load_dotenv()

app = Flask(__name__)

# This service is meant to be called by the Node gateway (server to server),
# which does not need CORS. Set ALLOWED_ORIGINS (comma-separated) to limit
# which websites may call it from a browser; unset keeps the old open setting.
_origins = [o.strip() for o in os.getenv('ALLOWED_ORIGINS', '').split(',') if o.strip()]
CORS(app, origins=_origins or '*')

# Optional shared secret. When ML_API_KEY is set, requests to /predict must
# send it in the X-Internal-Key header, so only the gateway (which checks the
# user's JWT) can use the model. Leave it unset to keep the old behaviour.
ML_API_KEY = os.getenv('ML_API_KEY')

# ---------------------------------------------------------------------------
# Load the model bundle produced by train.py.
# Expected shape: { 'pipeline': Pipeline, 'metadata': { ... } }
# ---------------------------------------------------------------------------
MODEL_PATH = os.getenv('MODEL_PATH', 'models/bean_model.pkl')
bundle = joblib.load(MODEL_PATH)
pipeline = bundle['pipeline']
META = bundle['metadata']

preprocessor = pipeline.named_steps['preprocess']
regressor = pipeline.named_steps['regressor']
explainer = shap.TreeExplainer(regressor)
FEATURE_NAMES = preprocessor.get_feature_names_out()

FEATURE_COLS = META['feature_cols']
# Older bundles have no support table; the app then skips the "tested in
# trials" information instead of failing.
SUPPORT = META.get('support')

print(f"Loaded model. sklearn={META.get('sklearn_version')}")
print(f"Varieties: {META['variety_options']}")
print(f"Seasons:   {META['season_options']}")
print(f"Candidate packages per request: "
      f"{len(META['fertilizer_options']) * len(META['lime_options']) * len(META['inoculation_options'])}")


# ---------------------------------------------------------------------------
# Friendly names for the explanation card
# ---------------------------------------------------------------------------
FEATURE_LABELS = {
    'variety': 'Bean variety',
    'fertilizer_treatment': 'Fertilizer',
    'lime_treatment': 'Lime',
    'inoculation': 'Seed treatment',
    'season': 'Season',
}

LIME_LABELS = {
    'With lime': 'Add lime',
    'Without lime': 'No lime',
}

INOCULATION_LABELS = {
    'Inoculated': 'Treat seed with inoculant',
    'Not inoculated': 'Seed not treated',
}

FERTILIZER_LABELS = {
    'NONE': 'No fertilizer',
}


# ---------------------------------------------------------------------------
# Variety names, exactly as recorded in the KALRO-CIAT/PABRA trial data.
#
# The previous version mapped these to market names (Kenya Umoja -> Rosecoco,
# Kenya Tamu -> Wairimu, RWV -> Mwitemania). Those are different varieties:
# KAT B1 is a yellow bush bean, Rosecoco is GLP 2, Wairimu is a small red bean
# and Mwitemania is GLP X92. Advice from one variety's trials must not be shown
# as advice for another, so the trial names are used as they are.
# 'market' is kept as a key so the frontend does not break.
# ---------------------------------------------------------------------------
VARIETY_DISPLAY = {
    'Kenya Umoja': {
        'market': 'Kenya Umoja',
        'code': 'KAT B1',
        'label': 'Kenya Umoja (KAT B1, yellow bean)',
    },
    'Kenya Tamu': {
        'market': 'Kenya Tamu',
        'code': 'MAC 34',
        'label': 'Kenya Tamu (MAC 34)',
    },
    'RWV Variety': {
        'market': 'RWV climbing line',
        'code': 'RWV',
        'label': 'RWV climbing bean line',
    },
}

# Below this ranking-agreement level the top two packages are treated as a
# near tie and the farmer is told so.
CLOSE_CALL_AGREEMENT = 0.65


def friendly_fertilizer(name):
    return FERTILIZER_LABELS.get(name, name)


def friendly_lime(name):
    return LIME_LABELS.get(name, name)


def friendly_inoculation(name):
    return INOCULATION_LABELS.get(name, name)


def variety_display(value):
    return VARIETY_DISPLAY.get(value, {
        'market': value,
        'code': '',
        'label': value,
    })


def match_option(value, options):
    """Accept a value regardless of case or surrounding spaces."""
    if value is None:
        return None
    text = str(value).strip().lower()
    for option in options:
        if option.lower() == text:
            return option
    return None


def support_count(variety, season, fert, lime, inoc):
    """How many trial observations tested exactly this package. None if unknown."""
    if SUPPORT is None:
        return None
    return SUPPORT.get('|'.join([variety, season, fert, lime, inoc]), 0)


# ---------------------------------------------------------------------------
# Build the full grid of input packages we consider for a request
# ---------------------------------------------------------------------------
def build_candidates(variety, season):
    rows = []
    for fert, lime, inoc in itertools.product(
        META['fertilizer_options'],
        META['lime_options'],
        META['inoculation_options'],
    ):
        rows.append({
            'variety': variety,
            'season': season,
            'fertilizer_treatment': fert,
            'lime_treatment': lime,
            'inoculation': inoc,
        })
    return pd.DataFrame(rows)


def transform(rows_df):
    X = preprocessor.transform(rows_df[FEATURE_COLS])
    return X.toarray() if hasattr(X, 'toarray') else X


def tree_predictions(X):
    """Predictions from each of the forest's trees: shape (n_trees, n_rows)."""
    return np.stack([tree.predict(X) for tree in regressor.estimators_])


def describe_feature(encoded_name):
    """Turn an encoded column such as 'cat__lime_treatment_With lime' into text."""
    stripped = encoded_name.split('__', 1)[1]
    for base, label in FEATURE_LABELS.items():
        if stripped.startswith(base + '_'):
            category = stripped[len(base) + 1:]
            if base == 'lime_treatment':
                display = friendly_lime(category)
            elif base == 'inoculation':
                display = friendly_inoculation(category)
            elif base == 'fertilizer_treatment':
                display = friendly_fertilizer(category)
            elif base == 'variety':
                display = variety_display(category)['market']
            else:
                display = category
            return base, f"{label}: {display}"
    return None, stripped


def feature_contributions(shap_row, x_row):
    """
    Combine SHAP values per original feature.

    One-hot encoding splits each feature into one column per value, and SHAP
    scores every column, including values the package does NOT use (a 0 in
    "Lime: No lime" still shifts the prediction). Summing a feature's columns
    gives the total effect of the value actually chosen, labelled with that
    value. Returns {feature: (label, contribution)}.
    """
    totals, labels = {}, {}
    for name, val, x in zip(FEATURE_NAMES, shap_row, x_row):
        base, factor = describe_feature(name)
        if base is None:
            continue
        totals[base] = totals.get(base, 0.0) + float(val)
        if x == 1:
            labels[base] = factor
    return {b: (labels.get(b, FEATURE_LABELS[b]), v) for b, v in totals.items()}


# ---------------------------------------------------------------------------
# SHAP — features that raised the score of the top package
# ---------------------------------------------------------------------------
def explain_row(X_row, top_n=4):
    contrib = feature_contributions(explainer.shap_values(X_row)[0], X_row[0])
    pairs = sorted(((lbl, v) for lbl, v in contrib.values() if v > 0), key=lambda p: -p[1])
    return [
        {'factor': factor, 'weight': round(val / 500.0, 3), 'rawImpact': round(val, 1)}
        for factor, val in pairs[:top_n]
    ]


# ---------------------------------------------------------------------------
# SHAP — why the top package beat the runner-up
#
# Both packages share the variety and season, so only the treatments differ.
# Subtracting the runner-up's per-feature contributions from the top
# package's shows which treatment choices put it first.
# ---------------------------------------------------------------------------
def explain_difference(X_top, X_next, top_n=3):
    top = feature_contributions(explainer.shap_values(X_top)[0], X_top[0])
    nxt = feature_contributions(explainer.shap_values(X_next)[0], X_next[0])
    rows = []
    for base, (label, val) in top.items():
        if base in ('variety', 'season'):
            continue
        diff = val - nxt[base][1]
        if abs(diff) > 1e-9:
            rows.append({'factor': label, 'rawImpact': round(diff, 1), 'helps': diff > 0})
    return sorted(rows, key=lambda r: -abs(r['rawImpact']))[:top_n]


def soil_context(ph, carbon, recommends_lime):
    """Agronomy guidance from soil values. Clearly marked as not from the model."""
    messages = []
    try:
        ph_val = float(ph) if ph not in (None, '') else None
    except (TypeError, ValueError):
        ph_val = None
        messages.append({
            'topic': 'soil_ph_error',
            'message': 'Could not read the soil pH value. It was not used.',
            'affectsPrediction': False,
        })

    if ph_val is not None:
        if not 3.0 <= ph_val <= 10.0:
            messages.append({
                'topic': 'soil_ph_error',
                'message': f'A soil pH of {ph_val:g} is outside the normal range for farm soils. Please check the test result.',
                'affectsPrediction': False,
            })
        elif ph_val < 5.5:
            messages.append({
                'topic': 'soil_ph',
                'message': (
                    f'Your soil pH of {ph_val:g} is acidic. Beans prefer pH 5.8 to 6.5, and liming is '
                    'generally advised below 5.5. '
                    + ('This agrees with the package above, which includes lime.' if recommends_lime
                       else 'The package above does not include lime because the model only learned from trial '
                            'averages, so consider adding lime based on your soil test.')
                    + ' This advice comes from agronomic guidelines, not from the model.'
                ),
                'affectsPrediction': False,
            })
        else:
            messages.append({
                'topic': 'soil_ph',
                'message': (
                    f'Your soil pH of {ph_val:g} is not strongly acidic. '
                    + ('The package above includes lime; with your pH you may not need it, so check with '
                       'an extension officer before buying.' if recommends_lime
                       else 'This fits the package above, which does not include lime.')
                    + ' This advice comes from agronomic guidelines, not from the model.'
                ),
                'affectsPrediction': False,
            })

    if carbon not in (None, ''):
        messages.append({
            'topic': 'soil_carbon',
            'message': 'Your organic carbon value was recorded but not used: soil values made the model '
                       'less accurate in testing, so it ranks packages without them.',
            'affectsPrediction': False,
        })
    return messages


def require_internal_key():
    if ML_API_KEY and request.headers.get('X-Internal-Key') != ML_API_KEY:
        return jsonify({'error': 'Unauthorized'}), 401
    return None


# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------
@app.route('/health')
def health():
    return jsonify({
        'status': 'ok',
        'service': 'beanlink-ml',
        'sklearn_version': META.get('sklearn_version'),
        'varieties': META['variety_options'],
        'seasons': META['season_options'],
    })


# ---------------------------------------------------------------------------
# The recommendation endpoint
# ---------------------------------------------------------------------------
@app.route('/predict', methods=['POST'])
@app.route('/recommend', methods=['POST'])
def recommend():
    denied = require_internal_key()
    if denied:
        return denied

    data = request.get_json(silent=True)
    if data is None:
        return jsonify({
            'error': 'Request must be JSON with Content-Type: application/json'
        }), 400

    raw_variety = data.get('variety')
    raw_season = data.get('season')
    challenge = data.get('challenge')

    if not raw_variety or not raw_season:
        return jsonify({
            'error': 'Please select a bean variety and a season.'
        }), 400

    variety = match_option(raw_variety, META['variety_options'])
    if variety is None:
        return jsonify({
            'error': f'We do not have trial data for "{raw_variety}". '
                     f'Available: {", ".join(META["variety_options"])}'
        }), 400

    season = match_option(raw_season, META['season_options'])
    if season is None:
        return jsonify({
            'error': f'Unknown season "{raw_season}". Available: {", ".join(META["season_options"])}'
        }), 400

    # Score every candidate package
    candidates = build_candidates(variety, season)
    X_all = transform(candidates)
    per_tree = tree_predictions(X_all)                     # (n_trees, n_candidates)
    candidates['predicted_gain'] = per_tree.mean(axis=0)   # same as pipeline.predict
    order = np.argsort(-candidates['predicted_gain'].to_numpy(), kind='stable')
    candidates = candidates.iloc[order].reset_index(drop=True)
    per_tree = per_tree[:, order]
    X_all = X_all[order]

    top = candidates.iloc[0]
    runner_ups = candidates.iloc[1:4]

    # How sure is the ranking? Share of the forest's trees that also put the
    # top package above the runner-up. 1.0 = every tree agrees.
    agreement = float(np.mean(per_tree[:, 0] > per_tree[:, 1])) if len(candidates) > 1 else 1.0
    close_call = agreement < CLOSE_CALL_AGREEMENT

    # Was the top package actually tested for this variety and season?
    top_support = support_count(variety, season, top['fertilizer_treatment'],
                                top['lime_treatment'], top['inoculation'])

    # SHAP on the top recommendation, and on what separates it from the next
    explanation = explain_row(X_all[[0]], top_n=4)
    comparison = explain_difference(X_all[[0]], X_all[[1]]) if len(candidates) > 1 else []

    # Friendly display values
    display = variety_display(variety)
    fert_text = friendly_fertilizer(top['fertilizer_treatment'])
    lime_text = friendly_lime(top['lime_treatment']).lower()
    inoc_text = friendly_inoculation(top['inoculation']).lower()

    summary = (
        f"Using the selected variety ({display['market']}) and historical season ({season}), "
        f"the model ranked this package highest out of {len(candidates)}: "
        f"{fert_text}, {lime_text}, and {inoc_text}."
    )

    contextMessages = []

    if close_call:
        contextMessages.append({
            "topic": "close_call",
            "message": (
                "The top options are very close. The next best package scored almost the same, "
                "so either is a reasonable choice. Price and availability can decide."
            ),
            "affectsPrediction": False,
        })

    if top_support == 0:
        contextMessages.append({
            "topic": "untested_package",
            "message": (
                "This exact combination was not tested for this variety and season in the trials. "
                "The model ranked it highly from related results, so treat it with extra caution."
            ),
            "affectsPrediction": False,
        })

    contextMessages.extend(soil_context(
        data.get('ph'), data.get('tot_carbon'),
        recommends_lime=(top['lime_treatment'] == 'With lime'),
    ))

    locality = (data.get('locality') or '').strip()
    if locality:
        contextMessages.append({
            "topic": "locality",
            "message": f"Your farm location ({locality}) was recorded, but the model does not use location, "
                       "so the ranking is the same everywhere.",
            "affectsPrediction": False,
        })

    if challenge == "rain":
        contextMessages.append({
            "topic": "rainfall",
            "message": "You indicated insufficient rainfall is a concern. This model does not assess current weather. Ensure the soil is moist before applying this fertilizer.",
            "affectsPrediction": False
        })
    elif challenge == "pests":
        contextMessages.append({
            "topic": "pests",
            "message": "You indicated pests are a concern. Ensure you use certified seeds and practice crop rotation alongside this fertilizer.",
            "affectsPrediction": False
        })
    elif challenge == "weeds":
        contextMessages.append({
            "topic": "weeds",
            "message": "You indicated weeds are a concern. Keep the field clear for the first 4-6 weeks to give the beans a strong start.",
            "affectsPrediction": False
        })
    elif challenge == "budget":
        contextMessages.append({
            "topic": "budget",
            "message": "You indicated budget is a concern. We recommend checking the current market price of these inputs before purchasing. Do not substitute lime or inoculant for fertilizer, as they serve different purposes.",
            "affectsPrediction": False
        })

    return jsonify({
        'recommendation': {
            'seed': variety,
            'seedLabel': display['label'],
            'seedMarket': display['market'],
            'seedCode': display['code'],
            'fertilizer': top['fertilizer_treatment'],
            'fertilizerDisplay': friendly_fertilizer(top['fertilizer_treatment']),
            'soilAmendment': top['lime_treatment'],
            'soilAmendmentDisplay': friendly_lime(top['lime_treatment']),
            'inoculation': top['inoculation'],
            'inoculationDisplay': friendly_inoculation(top['inoculation']),
            'testedInTrials': None if top_support is None else top_support > 0,
            'trialObservations': top_support,
        },
        'explanation': explanation,
        # New: treatment choices that put this package ahead of the next one.
        'comparison': comparison,
        # New: how consistently the forest ranks the top package first.
        'confidence': {
            'treeAgreement': round(agreement, 2),
            'closeCall': close_call,
            'level': 'low' if close_call else ('high' if agreement >= 0.85 else 'medium'),
        },
        'candidatesScored': int(len(candidates)),
        'summary': summary,
        'contextMessages': contextMessages,
        'alternatives': [
            {
                'fertilizer': r['fertilizer_treatment'],
                'fertilizerDisplay': friendly_fertilizer(r['fertilizer_treatment']),
                'lime': r['lime_treatment'],
                'limeDisplay': friendly_lime(r['lime_treatment']),
                'inoculation': r['inoculation'],
                'inoculationDisplay': friendly_inoculation(r['inoculation']),
                'predictedGain': round(float(r['predicted_gain']), 0),
            }
            for _, r in runner_ups.iterrows()
        ],
        'disclaimer': (
            "Your actual harvest will depend on your soil, "
            "the weather, and how you manage the crop."
        ),
    })


if __name__ == '__main__':
    port = int(os.getenv('PORT', 5001))
    # Never run the debugger on a public server: set FLASK_DEBUG=1 locally only.
    app.run(host='0.0.0.0', port=port, debug=os.getenv('FLASK_DEBUG') == '1')