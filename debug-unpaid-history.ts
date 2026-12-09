/**
 * Read-only audit (GRW-38): did unpaid subscriptions carry MRR, and how much of
 * the October MRR drop is a correction vs real churn?
 *
 * For every subscription that stopped paying, compares when its MRR ended:
 *  - "paid end":  end of the last paid service period (what LS counts)
 *  - "pre-fix":   sync before Nov 10 2026 (past_due/unpaid/paused never end,
 *                 cancelled at updated_at, expired at ends_at || updated_at)
 *  - "current":   current sync (non-active statuses cancelled at paid end;
 *                 expired at the earlier of ends_at and paid end)
 * Usage: npx tsx debug-unpaid-history.ts
 */
import "varlock/auto-load";
import {
  getAllLemonSqueezyProducts,
  getAllLemonSqueezyVariants,
  getAllLemonSqueezySubscriptions,
  getAllLemonSqueezySubscriptionInvoices,
} from "./libs/lemonSqueezy.js";
import { chartMogulApi, getAllChartMogulCustomers } from "./libs/chartMogul.js";
import { calculateServicePeriodEnd, getCancellationDate } from "./libs/sync-utils.js";

const $ = (c: number) => `$${(c / 100).toFixed(2)}`;
const d = (x: Date | string | null | undefined) =>
  x ? new Date(x).toISOString().slice(0, 10) : "";
const NOW = new Date();
const FIX_DATE = new Date("2026-11-10T00:00:00Z");
const MONTH_ENDS = ["2026-06-30", "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30"].map(
  (s) => new Date(`${s}T23:59:59Z`)
);

async function main() {
  // Variant intervals (same rule as the sync: variant interval, else monthly)
  const intervalByVariant = new Map<string, { unit: "month" | "year"; count: number }>();
  for (const p of await getAllLemonSqueezyProducts()) {
    for (const v of await getAllLemonSqueezyVariants(parseInt(p.id))) {
      const unit = v.attributes.interval === "year" ? "year" : "month";
      intervalByVariant.set(String(v.id), { unit, count: v.attributes.interval_count || 1 });
    }
  }

  const subs = await getAllLemonSqueezySubscriptions();
  const invoices = await getAllLemonSqueezySubscriptionInvoices();
  const invBySub = new Map<string, any[]>();
  for (const inv of invoices) {
    const id = String(inv.attributes.subscription_id);
    if (!invBySub.has(id)) invBySub.set(id, []);
    invBySub.get(id)!.push(inv);
  }

  const invStatusCounts: Record<string, number> = {};
  for (const inv of invoices) invStatusCounts[inv.attributes.status] = (invStatusCounts[inv.attributes.status] || 0) + 1;
  const subStatusCounts: Record<string, number> = {};
  for (const s of subs) subStatusCounts[s.attributes.status] = (subStatusCounts[s.attributes.status] || 0) + 1;
  console.log("LS subscription statuses:", subStatusCounts);
  console.log("LS invoice statuses:", invStatusCounts);

  // Current ChartMogul MRR per subscription external_id (from CM, not recomputed)
  const cmMrr = new Map<string, { status: string; mrr: number }>();
  for (const c of await getAllChartMogulCustomers()) {
    let cursor: string | undefined;
    do {
      const res = await chartMogulApi.get(`/customers/${c.uuid}/subscriptions`, {
        params: { per_page: 200, ...(cursor ? { cursor } : {}) },
      });
      for (const s of res.data.entries) cmMrr.set(String(s.external_id), { status: s.status, mrr: s.mrr });
      cursor = res.data.has_more ? res.data.cursor : undefined;
    } while (cursor);
  }

  type Row = {
    sub: string; email: string; variant: string; status: string;
    monthly: number; paidStart: Date | null; paidEnd: Date | null;
    firstUnpaid: string; updatedAt: string; endsAt: string; renewsAt: string;
    preFixEnd: Date | null; currentEnd: Date | null;
  };
  const rows: Row[] = [];

  for (const s of subs) {
    const a = s.attributes;
    const iv = intervalByVariant.get(String(a.variant_id)) || { unit: "month" as const, count: 1 };
    const months = iv.unit === "year" ? 12 * iv.count : iv.count;
    const all = (invBySub.get(String(s.id)) || []).sort((x, y) =>
      (x.attributes.billing_at || x.attributes.created_at).localeCompare(y.attributes.billing_at || y.attributes.created_at)
    );
    const paid = all.filter((i) => i.attributes.status === "paid");
    if (paid.length === 0) continue;
    const last = paid[paid.length - 1];
    const lastStart = new Date(last.attributes.billing_at || last.attributes.created_at);
    const paidEnd = calculateServicePeriodEnd(lastStart, iv.unit, iv.count);
    const firstPaid = new Date(paid[0].attributes.billing_at || paid[0].attributes.created_at);
    const firstUnpaid = all.find(
      (i) => i.attributes.status !== "paid" && i.attributes.status !== "refunded" &&
        (i.attributes.billing_at || i.attributes.created_at) > (last.attributes.billing_at || last.attributes.created_at)
    );
    // net monthly amount (USD, excl. tax), approximate
    const net = (last.attributes.total_usd ?? last.attributes.total) - (last.attributes.tax_usd ?? last.attributes.tax ?? 0);
    const monthly = Math.round(net / months);

    const status = a.status;
    let preFixEnd: Date | null = null;
    let currentEnd: Date | null = null;
    if (status === "cancelled") preFixEnd = currentEnd = new Date(a.updated_at);
    else if (status === "expired") {
      preFixEnd = new Date(a.ends_at || a.updated_at);
      currentEnd = new Date(getCancellationDate({ status, lastPaidPeriodEnd: paidEnd, endsAt: a.ends_at, updatedAt: a.updated_at, now: NOW }));
    }
    else if (["past_due", "unpaid", "paused", "suspended"].includes(status)) {
      preFixEnd = null; // never cancelled before the fix
      currentEnd = paidEnd > NOW ? NOW : paidEnd;
    }
    rows.push({
      sub: String(s.id), email: a.user_email, variant: `${a.product_name} - ${a.variant_name}`, status,
      monthly, paidStart: firstPaid, paidEnd, firstUnpaid: d(firstUnpaid?.attributes.billing_at || firstUnpaid?.attributes.created_at),
      updatedAt: d(a.updated_at), endsAt: d(a.ends_at), renewsAt: d(a.renews_at), preFixEnd, currentEnd,
    });
  }

  const activeAt = (r: Row, t: Date, end: Date | null) =>
    r.paidStart! <= t && (end === null || end > t);

  // Overstatement per month: MRR counted after the paid period ended
  console.log("\n=== Modelled MRR at month end (USD, net, approx) ===");
  console.table(
    MONTH_ENDS.map((t) => {
      const truth = rows.filter((r) => activeAt(r, t, r.paidEnd)).reduce((a, r) => a + r.monthly, 0);
      const pre = rows.filter((r) => activeAt(r, t, r.preFixEnd)).reduce((a, r) => a + r.monthly, 0);
      const cur = rows.filter((r) => activeAt(r, t, r.currentEnd)).reduce((a, r) => a + r.monthly, 0);
      const overPre = rows.filter((r) => activeAt(r, t, r.preFixEnd) && !(r.paidEnd! > t));
      const overCur = rows.filter((r) => activeAt(r, t, r.currentEnd) && !(r.paidEnd! > t));
      return {
        month_end: d(t), paid_only: $(truth), pre_fix: $(pre), current: $(cur),
        overstated_pre_fix: `${$(pre - truth)} (${overPre.length} subs)`,
        overstated_current: `${$(cur - truth)} (${overCur.length} subs)`,
      };
    })
  );

  // Subscriptions whose paid period ended Jun 15 - Aug 31 and that never paid again
  console.log("\n=== Stopped paying mid-Jul window (paid period ended 2026-06-15..2026-08-31) ===");
  console.table(
    rows
      .filter((r) => r.paidEnd! >= new Date("2026-06-15") && r.paidEnd! <= new Date("2026-08-31T23:59:59Z") && r.status !== "active" && r.status !== "on_trial")
      .map((r) => ({
        sub: r.sub, email: r.email, plan: r.variant.slice(0, 32), ls_status: r.status, monthly: $(r.monthly),
        paid_end: d(r.paidEnd), first_unpaid_inv: r.firstUnpaid, updated_at: r.updatedAt, ends_at: r.endsAt,
        renews_at: r.renewsAt, pre_fix_end: r.preFixEnd ? d(r.preFixEnd) : "never", current_end: d(r.currentEnd),
        cm_now: cmMrr.has(r.sub) ? `${cmMrr.get(r.sub)!.status} ${$(cmMrr.get(r.sub)!.mrr)}` : "not in CM",
      }))
  );

  // October churn split under the pre-fix logic (what was reported at the time)
  const octStart = new Date("2026-10-01T00:00:00Z");
  const octEnd = new Date("2026-10-31T23:59:59Z");
  const splitFor = (label: string, endOf: (r: Row) => Date | null) => {
    const churned = rows.filter((r) => {
      const e = endOf(r);
      return e && e >= octStart && e <= octEnd && r.paidStart! < octStart;
    });
    const correction = churned.filter((r) => r.paidEnd! < octStart);
    const real = churned.filter((r) => r.paidEnd! >= octStart);
    console.log(`\n=== October churn, ${label} ===`);
    console.log(`Total: ${$(churned.reduce((a, r) => a + r.monthly, 0))} across ${churned.length} subs`);
    console.log(`Correction (paid period ended before Oct): ${$(correction.reduce((a, r) => a + r.monthly, 0))} across ${correction.length} subs`);
    console.log(`Real churn (paid period ended in/after Oct): ${$(real.reduce((a, r) => a + r.monthly, 0))} across ${real.length} subs`);
    console.table(
      correction.map((r) => ({
        sub: r.sub, email: r.email, status: r.status, monthly: $(r.monthly), paid_end: d(r.paidEnd),
        churned_on: d(endOf(r)), months_overstated: ((endOf(r)!.getTime() - r.paidEnd!.getTime()) / 2.63e9).toFixed(1),
      }))
    );
  };
  splitFor("pre-fix logic (as reported before Nov 10)", (r) => r.preFixEnd);
  splitFor("current logic (restated in ChartMogul today)", (r) => r.currentEnd);

  // Expired subs whose ends_at is well after the paid end (still overstated today)
  const lagging = rows.filter((r) => r.status === "expired" && r.currentEnd && r.currentEnd.getTime() - r.paidEnd!.getTime() > 7 * 864e5);
  console.log(`\n=== Expired subs with ends_at > 7 days after paid end (still overstated today): ${lagging.length} ===`);
  console.table(
    lagging
      .filter((r) => r.currentEnd! >= new Date("2026-05-01"))
      .map((r) => ({ sub: r.sub, email: r.email, monthly: $(r.monthly), paid_end: d(r.paidEnd), ends_at: r.endsAt, days_extra: Math.round((r.currentEnd!.getTime() - r.paidEnd!.getTime()) / 864e5) }))
  );
  void FIX_DATE;
}

main().catch((e) => {
  console.error(e?.response?.data || e);
  process.exit(1);
});
