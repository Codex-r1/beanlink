"""
Train and evaluate the BeanLink input-recommendation model.

Usage:
    python train.py path/to/bean_input_trials_2010_2012_unified.csv
    (or set BEAN_CSV_PATH in the environment)

What changed from the previous version:
  * Cross-validation now evaluates the SAME model configuration that is
    deployed (300 trees, min_samples_split=5). Before, the folds used 100
    trees with default settings, so the reported numbers described a
    different model from the one in production.
  * Besides MAE/RMSE it reports R², the per-trial Spearman ranking
    correlation, and recommendation quality: how often the top-ranked
    package was the best one actually tested in a held-out trial, and how
    much yield gain was missed when it was not ("regret").
  * Every metric is compared with a simple baseline (average gain of each
    fertilizer in the training trials), so you can say what the Random
    Forest adds over a lookup table.
  * The final model, its settings and the saved bundle format are unchanged,
    so app.py keeps working. With the same data and random_state, retraining
    produces the same model.
"""
import os
import sys

import joblib
import numpy as np
import pandas as pd
import sklearn
from scipy.stats import spearmanr
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import RandomForestRegressor
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
from sklearn.model_selection import LeaveOneGroupOut
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder

CSV_PATH = (
    sys.argv[1] if len(sys.argv) > 1
    else os.getenv('BEAN_CSV_PATH', 'data/bean_input_trials_2010_2012_unified.csv')
)
MODEL_PATH = os.getenv('MODEL_PATH', 'models/bean_model.pkl')

CATEGORICAL = ['variety', 'fertilizer_treatment', 'lime_treatment', 'inoculation', 'season']
PACKAGE = ['fertilizer_treatment', 'lime_treatment', 'inoculation']
TARGET = 'yield_gain_kg_ha'
GROUP = 'experiment_id'


def make_pipeline():
    """The one model configuration used for both evaluation and deployment."""
    return Pipeline([
        ('preprocess', ColumnTransformer(
            transformers=[('cat', OneHotEncoder(handle_unknown='ignore'), CATEGORICAL)]
        )),
        ('regressor', RandomForestRegressor(
            n_estimators=300,
            min_samples_split=5,
            random_state=42,
            n_jobs=-1,
        )),
    ])


def fertilizer_baseline(train_df, test_df):
    """Average gain of each fertilizer in the training trials."""
    means = train_df.groupby('fertilizer_treatment')[TARGET].mean()
    return test_df['fertilizer_treatment'].map(means).fillna(train_df[TARGET].mean()).to_numpy()


def ranking_scores(test_df, score_col):
    """
    Judge a score the way the app uses it: as a ranking of packages.

    Within each held-out trial, and for each variety and season grown in it,
    average the observed gain of every package that was actually tested, then:
      * spearman: rank agreement between the scores and the observed gains
      * hit:      1 if the top-scored package was the best observed one
      * regret:   observed gain of the best package minus that of the
                  top-scored one (0 when it picked the best), in kg/ha
    """
    out = []
    for _, g in test_df.groupby(['variety', 'season']):
        pk = g.groupby(PACKAGE).agg(actual=(TARGET, 'mean'), score=(score_col, 'mean')).reset_index()
        if len(pk) < 2:
            continue  # a single package cannot be ranked
        rho = spearmanr(pk['score'], pk['actual']).correlation
        pick = pk.loc[pk['score'].idxmax()]
        best = pk['actual'].max()
        out.append({
            'spearman': rho,
            'hit': float(np.isclose(pick['actual'], best)),
            'regret': float(best - pick['actual']),
        })
    return out


# ---------------------------------------------------------------------------
# Load data
# ---------------------------------------------------------------------------
df = pd.read_csv(CSV_PATH)
df = df.dropna(subset=[TARGET] + CATEGORICAL).reset_index(drop=True)
for col in CATEGORICAL:
    df[col] = df[col].astype(str).str.strip()

n_packages = (df['fertilizer_treatment'].nunique() * df['lime_treatment'].nunique()
              * df['inoculation'].nunique())
print(f"Loaded {len(df)} rows from {df[GROUP].nunique()} experiments")
print(f"Candidate packages per request: {n_packages} "
      f"({df['fertilizer_treatment'].nunique()} fertilizer x "
      f"{df['lime_treatment'].nunique()} lime x {df['inoculation'].nunique()} inoculation)\n")

# ---------------------------------------------------------------------------
# Evaluation: leave one experiment (trial site) out at a time
# ---------------------------------------------------------------------------
logo = LeaveOneGroupOut()
pred_ml = np.zeros(len(df))
pred_base = np.zeros(len(df))
folds = []

print(f"Running leave-one-experiment-out cross-validation ({df[GROUP].nunique()} folds)...")
for train_idx, test_idx in logo.split(df, groups=df[GROUP]):
    train_df, test_df = df.iloc[train_idx], df.iloc[test_idx].copy()

    model = make_pipeline().fit(train_df[CATEGORICAL], train_df[TARGET])
    pred_ml[test_idx] = model.predict(test_df[CATEGORICAL])
    pred_base[test_idx] = fertilizer_baseline(train_df, test_df)

    test_df['ml'] = pred_ml[test_idx]
    test_df['base'] = pred_base[test_idx]
    ml_rank = ranking_scores(test_df, 'ml')
    base_rank = ranking_scores(test_df, 'base')
    if ml_rank:
        folds.append({
            'experiment': test_df[GROUP].iloc[0],
            'ml_spearman': np.nanmean([r['spearman'] for r in ml_rank]),
            'base_spearman': np.nanmean([r['spearman'] for r in base_rank]),
            'ml_hit': np.mean([r['hit'] for r in ml_rank]),
            'base_hit': np.mean([r['hit'] for r in base_rank]),
            'ml_regret': np.mean([r['regret'] for r in ml_rank]),
            'base_regret': np.mean([r['regret'] for r in base_rank]),
        })

y = df[TARGET].to_numpy()
f = pd.DataFrame(folds)


def row(name, ml, base, fmt):
    print(f"{name:<36}{fmt.format(ml):>16}{fmt.format(base):>16}")


print("\n=== MODEL EVALUATION (held-out experiments) ===")
print(f"{'':<36}{'Random Forest':>16}{'Fert. baseline':>16}")
print("Prediction accuracy")
row("  MAE (kg/ha, lower is better)", mean_absolute_error(y, pred_ml), mean_absolute_error(y, pred_base), "{:.1f}")
row("  RMSE (kg/ha, lower is better)", np.sqrt(mean_squared_error(y, pred_ml)),
    np.sqrt(mean_squared_error(y, pred_base)), "{:.1f}")
row("  R² (higher is better)", r2_score(y, pred_ml), r2_score(y, pred_base), "{:.3f}")
print(f"Ranking quality ({len(f)} trials with 2+ packages)")
row("  Mean Spearman (higher is better)", f['ml_spearman'].mean(), f['base_spearman'].mean(), "{:+.3f}")
row("  Trials with positive Spearman", int((f['ml_spearman'] > 0).sum()), int((f['base_spearman'] > 0).sum()), "{:d}")
row("  Picked the best package (%)", 100 * f['ml_hit'].mean(), 100 * f['base_hit'].mean(), "{:.0f}")
row("  Gain missed vs best (kg/ha)", f['ml_regret'].mean(), f['base_regret'].mean(), "{:.1f}")
print("===============================================")
print("Spearman per trial:", ", ".join(f"{s:+.2f}" for s in f['ml_spearman']))
print("Note: a negative R² means the model cannot predict the exact yield gain at a new site;"
      "\nthe ranking rows show whether it still orders packages usefully.\n")

# ---------------------------------------------------------------------------
# Final model, trained on all data for deployment
# ---------------------------------------------------------------------------
print("Training final model on all data...")
final_pipeline = make_pipeline().fit(df[CATEGORICAL], df[TARGET])
print("Final model trained.")

metadata = {
    'fertilizer_options': sorted(df['fertilizer_treatment'].unique().tolist()),
    'lime_options': sorted(df['lime_treatment'].unique().tolist()),
    'inoculation_options': sorted(df['inoculation'].unique().tolist()),
    'variety_options': sorted(df['variety'].unique().tolist()),
    'season_options': sorted(df['season'].unique().tolist()),
    'feature_cols': CATEGORICAL,
    'target': TARGET,
    'sklearn_version': sklearn.__version__,
    # How many trial observations back each (variety, season, package)
    # combination. app.py uses this to say whether a recommended package was
    # actually tested or is an extrapolation by the model.
    'support': {
        '|'.join(map(str, k)): int(v)
        for k, v in df.groupby(['variety', 'season'] + PACKAGE).size().items()
    },
    'cv_metrics': {
        'mae': float(mean_absolute_error(y, pred_ml)),
        'rmse': float(np.sqrt(mean_squared_error(y, pred_ml))),
        'r2': float(r2_score(y, pred_ml)),
        'mean_spearman': float(f['ml_spearman'].mean()),
        'positive_spearman_trials': int((f['ml_spearman'] > 0).sum()),
        'n_trials': int(len(f)),
        'hit_rate': float(f['ml_hit'].mean()),
        'mean_regret': float(f['ml_regret'].mean()),
    },
}

os.makedirs(os.path.dirname(MODEL_PATH) or '.', exist_ok=True)
joblib.dump({'pipeline': final_pipeline, 'metadata': metadata}, MODEL_PATH)
print(f"\nSaved {MODEL_PATH} ({os.path.getsize(MODEL_PATH) / 1024:.1f} KB)")