import { useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { getReportNotifications } from "../api";

// Poll often enough that a status change shows up within half a minute.
const POLL_MS = 30000;
const RECENT_DAYS = 14;
const storageKey = (userId) => `beanlink_order_alerts_${userId}`;

function readSeen(userId) {
  try {
    return JSON.parse(localStorage.getItem(storageKey(userId))) || {};
  } catch {
    return {};
  }
}

function writeSeen(userId, seen) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(seen));
  } catch {
    // The current view can still mark alerts as read.
  }
}

/*
 * Orders can arrive in two shapes: the formatted list used by the Orders page
 * (camelCase: rawId, myRole, fulfillmentStatus, counterpartyName …) or raw
 * database rows (snake_case: txn_id, seller_id, fulfillment_status …).
 * Normalise both so the alert rules only deal with one shape.
 */
function normaliseOrder(order, userId) {
  const rawId = order.rawId ?? order.txn_id ?? order.id;
  const sellerId = order.seller_id ?? order.sellerId;
  const myRole =
    order.myRole ??
    order.role ??
    (sellerId != null && String(sellerId) === String(userId) ? "seller" : "buyer");

  return {
    rawId,
    label: order.id ?? order.txn_id,
    myRole,
    status: String(order.status || "").toLowerCase(),
    paymentStatus: String(order.paymentStatus ?? order.payment_status ?? "").toLowerCase(),
    fulfillmentStatus: order.fulfillmentStatus ?? order.fulfillment_status ?? null,
    fulfillmentMethod: order.fulfillmentMethod ?? order.fulfillment_method ?? null,
    item: order.item ?? order.title ?? "your order",
    pickupPoint: order.pickupPoint ?? order.pickup_point ?? null,
    courierName: order.courierName ?? order.courier_name ?? null,
    eta: order.estimatedArrival ?? order.estimated_arrival ?? null,
    counterparty: order.counterpartyName ?? order.counterparty_name ?? order.counterparty ?? "",
    time: new Date(
      order.updatedAt ?? order.updated_at ??
      order.deliveredAt ?? order.delivered_at ??
      order.dispatchedAt ?? order.dispatched_at ??
      order.created_at ?? order.date
    ).getTime(),
    createdAt: new Date(order.created_at ?? order.date).getTime(),
  };
}

// Whether the order has been paid. Lists that do not carry a payment field
// fall back to the order status, where "pending" means not yet paid.
function isPaid(o) {
  if (o.paymentStatus) return o.paymentStatus === "paid";
  return o.status !== "pending" && o.status !== "cancelled" && o.status !== "failed";
}

function alertFor(o) {
  if (o.myRole === "seller") {
    if (o.fulfillmentStatus === "awaiting_seller" && isPaid(o)) {
      return {
        title: "New order received",
        body: `${o.item}${o.counterparty ? ` from ${o.counterparty}` : ""}. Paid and waiting for you.`,
      };
    }
    // Orders without fulfillment details yet still announce themselves once paid.
    if (!o.fulfillmentStatus && isPaid(o)) {
      return {
        title: "New order received",
        body: `${o.item}${o.counterparty ? ` from ${o.counterparty}` : ""}`,
      };
    }
    if (o.fulfillmentStatus === "delivered" && o.fulfillmentMethod === "delivery") {
      return {
        title: "Delivery confirmed",
        body: `${o.counterparty || "The buyer"} confirmed receiving ${o.item}.`,
      };
    }
    return null;
  }

  // Buyer side
  if (o.fulfillmentStatus === "ready_for_pickup") {
    return {
      title: "Ready for pickup",
      body: `${o.item} is ready${o.pickupPoint ? ` at ${o.pickupPoint}` : ""}. Show your pickup code to ${o.counterparty || "the seller"} when you collect it.`,
    };
  }
  if (o.fulfillmentStatus === "dispatched") {
    const eta = o.eta ? new Date(o.eta) : null;
    const etaText = eta && !Number.isNaN(eta.getTime())
      ? `, expected ${eta.toLocaleString("en-KE", { weekday: "short", hour: "numeric", minute: "2-digit" })}`
      : "";
    return {
      title: "Out for delivery",
      body: `${o.item} is on the way${o.courierName ? ` with ${o.courierName}` : o.counterparty ? ` from ${o.counterparty}` : ""}${etaText}. Open the order for their phone number.`,
    };
  }
  if (o.fulfillmentStatus === "delivered") {
    return {
      title: "Order completed",
      body: `${o.item} has been marked as received.`,
    };
  }
  return null;
}

function deriveOrderAlerts(orders, userId, seen) {
  const cutoff = Date.now() - RECENT_DAYS * 86400000;
  const alerts = [];

  for (const raw of orders) {
    const o = normaliseOrder(raw, userId);
    if (o.rawId == null || o.createdAt < cutoff) continue;

    const alert = alertFor(o);
    if (!alert) continue;

    // The state an alert belongs to. When the fulfillment status moves on,
    // the state changes and the alert shows as unread again.
    const state = `${o.fulfillmentStatus || "none"}|${isPaid(o) ? "paid" : "unpaid"}`;
    const id = `order:${o.rawId}`;

    alerts.push({
      id,
      key: `${id}:${state}`,
      status: state,
      unread: seen[id] !== state,
      time: Number.isFinite(o.time) ? o.time : o.createdAt,
      title: alert.title,
      body: alert.body,
      page: "order-detail",
      item: { orderId: o.rawId },
    });
  }

  return alerts;
}

function deriveReportAlerts(reports, isAdmin, seen) {
  return reports.map((report) => {
    const id = `report:${report.report_id}`;
    const status = isAdmin ? "submitted" : report.status;

    return {
      id,
      key: `${id}:${status}`,
      status,
      unread: seen[id] !== status,
      time: new Date(
        isAdmin ? report.created_at : report.resolved_at
      ).getTime(),
      title: isAdmin
        ? `New report #${report.report_id}`
        : `Report #${report.report_id} ${status}`,
      body: isAdmin
        ? report.reason
        : report.decision_reason
          ? `Decision reason: ${report.decision_reason}`
          : `Reported issue: ${report.reason}`,
      page: isAdmin ? "admin-reports" : null,
    };
  });
}

function timeAgo(ms) {
  if (!Number.isFinite(ms)) return "";

  const minutes = Math.floor((Date.now() - ms) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;

  const days = Math.floor(hours / 24);
  return `${days} day${days > 1 ? "s" : ""} ago`;
}

function useAlerts(user, loadOrders) {
  const [orderAlerts, setOrderAlerts] = useState([]);
  const [reportAlerts, setReportAlerts] = useState([]);
  const loadOrdersRef = useRef(loadOrders);
  const refreshRef = useRef(() => {});
  const seenRef = useRef({});
  const userId = user?.user_id;
  const isAdmin = user?.role === "admin";

  useEffect(() => {
    loadOrdersRef.current = loadOrders;
  }, [loadOrders]);

  useEffect(() => {
    setOrderAlerts([]);
    setReportAlerts([]);
    if (!userId) return;

    seenRef.current = readSeen(userId);
    let cancelled = false;
    let refreshing = false;

    async function refresh() {
      if (refreshing) return;
      refreshing = true;

      try {
        const [ordersResult, reportsResult] = await Promise.allSettled([
          // Admins do not buy or sell, so they only get report alerts.
          isAdmin
            ? Promise.resolve([])
            : Promise.resolve().then(() => loadOrdersRef.current()),
          Promise.resolve().then(() => getReportNotifications()),
        ]);

        if (cancelled) return;

        if (ordersResult.status === "fulfilled") {
          const orders = Array.isArray(ordersResult.value)
            ? ordersResult.value
            : [];
          setOrderAlerts(deriveOrderAlerts(orders, userId, seenRef.current));
        }

        if (reportsResult.status === "fulfilled") {
          const reports = reportsResult.value?.reports;
          setReportAlerts(
            deriveReportAlerts(
              Array.isArray(reports) ? reports : [],
              isAdmin,
              seenRef.current
            )
          );
        }
      } finally {
        refreshing = false;
      }
    }

    function refreshWhenVisible() {
      if (document.visibilityState === "visible") refresh();
    }

    refreshRef.current = refresh;
    refresh();
    const timer = setInterval(refreshWhenVisible, POLL_MS);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refreshWhenVisible);

    return () => {
      cancelled = true;
      refreshRef.current = () => {};
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshWhenVisible);
    };
  }, [userId, isAdmin]);

  const alerts = [...orderAlerts, ...reportAlerts].sort(
    (a, b) => (b.time || 0) - (a.time || 0)
  );

  function markRead(list) {
    if (!userId) return;

    const seen = { ...readSeen(userId), ...seenRef.current };
    for (const alert of list) {
      seen[alert.id] = alert.status;
    }
    seenRef.current = seen;
    writeSeen(userId, seen);

    const keys = new Set(list.map((alert) => alert.key));
    const update = (previous) =>
      previous.map((alert) =>
        keys.has(alert.key) ? { ...alert, unread: false } : alert
      );

    setOrderAlerts(update);
    setReportAlerts(update);
  }

  return {
    alerts,
    unreadCount: alerts.filter((alert) => alert.unread).length,
    markRead,
    refresh: () => refreshRef.current(),
  };
}

export default function NotificationBell({ user, loadOrders, goto }) {
  const { alerts, unreadCount, markRead, refresh } = useAlerts(user, loadOrders);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;

    function handleOutsideClick(event) {
      if (ref.current && !ref.current.contains(event.target)) {
        setOpen(false);
      }
    }

    function handleKeyDown(event) {
      if (event.key === "Escape") setOpen(false);
    }

    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  function toggle() {
    // Check for new alerts the moment the bell is opened.
    if (!open) refresh();
    setOpen((previous) => !previous);
  }

  function selectAlert(alert) {
    markRead([alert]);
    if (!alert.page) return;

    setOpen(false);
    goto(alert.page, alert.item);
  }

  return (
    <div className="relative shrink-0" ref={ref}>
      <button
        type="button"
        className="relative p-1"
        aria-label={`Notifications${unreadCount ? `, ${unreadCount} unread` : ""}`}
        aria-expanded={open}
        onClick={toggle}
        style={{ background: "transparent", border: "none", cursor: "pointer" }}
      >
        <Bell size={19} style={{ color: "var(--text-muted)" }} />
        {unreadCount > 0 && (
          <span
            className="absolute -top-1 -right-1 h-4 px-1 rounded-full text-[10px] font-bold flex items-center justify-center"
            style={{ minWidth: 16, background: "var(--amber)", color: "#fff" }}
          >
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className="agri-card z-30 fixed left-2 right-2 top-14 sm:absolute sm:left-auto sm:right-0 sm:top-auto sm:mt-2 sm:w-80"
          style={{ boxShadow: "0 8px 24px rgba(26, 29, 26, 0.12)" }}
        >
          <div
            className="flex items-center justify-between px-4 py-3 border-b"
            style={{ borderColor: "var(--border)" }}
          >
            <span className="font-semibold text-sm">Notifications</span>
            {unreadCount > 0 && (
              <button
                type="button"
                className="text-xs font-semibold underline"
                style={{ color: "var(--primary)" }}
                onClick={() => markRead(alerts)}
              >
                Mark all as read
              </button>
            )}
          </div>

          {alerts.length === 0 ? (
            <p
              className="px-4 py-6 text-sm text-center"
              style={{ color: "var(--text-muted)" }}
            >
              No notifications yet.
            </p>
          ) : (
            <div className="overflow-y-auto" style={{ maxHeight: 360 }}>
              {alerts.map((alert) => (
                <button
                  key={alert.key}
                  type="button"
                  className="w-full text-left px-4 py-3 border-b flex gap-3"
                  style={{
                    borderColor: "var(--border)",
                    background: alert.unread ? "var(--primary-soft)" : "transparent",
                    color: "var(--text)",
                  }}
                  onClick={() => selectAlert(alert)}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold">{alert.title}</div>
                    <div
                      className={
                        alert.page === null
                          ? "text-xs whitespace-pre-wrap break-words"
                          : "text-xs"
                      }
                      style={{ color: "var(--text-muted)" }}
                    >
                      {alert.body}
                    </div>
                    <div className="text-xs mt-0.5" style={{ color: "var(--text-faint)" }}>
                      {timeAgo(alert.time)}
                    </div>
                  </div>
                  {alert.unread && (
                    <span
                      aria-hidden="true"
                      className="w-2 h-2 rounded-full mt-1.5 shrink-0"
                      style={{ background: "var(--primary)" }}
                    />
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}