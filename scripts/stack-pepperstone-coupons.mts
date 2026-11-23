/**
 * One-off migration: give every quarterly Pepperstone subscriber BOTH tier
 * coupons (NAV21 + NAV30), so a plan change never again charges the upgrade
 * invoice without the discount (live case 2026-11-23, Yoon Siong, $29.88).
 *
 *   npx tsx --env-file=.env scripts/stack-pepperstone-coupons.mts             # live, dry run
 *   npx tsx --env-file=.env scripts/stack-pepperstone-coupons.mts --sub sub_… # one subscriber
 *   npx tsx --env-file=.env scripts/stack-pepperstone-coupons.mts --test      # test mode
 *   npx tsx --env-file=.env scripts/stack-pepperstone-coupons.mts --apply     # WRITE
 *
 * Scope: subscriptions that are active, trialing or past_due and carry exactly
 * ONE managed Pepperstone coupon. For each, the missing partner is added after
 * the existing one, with any stackable extra (EARLY10) kept after the pair.
 * Anything that isn't a plain "add the partner" (an unmanaged coupon beside
 * it, an annual price, an unknown plan, a wrong-interval coupon) is refused
 * and listed, never guessed.
 *
 * THE SAFETY PROOF: NAV21 only applies to single-market products and NAV30 to
 * combos + All Markets, so adding the partner must not change what anyone pays.
 * Every subscriber's next-invoice preview is taken before, simulated after
 * (create_preview with the new discount list — read-only), and on --apply
 * re-taken after the real write. A simulated change aborts that subscriber
 * before anything is written; a real change after the write reverts it to the
 * original discounts and is reported.
 *
 * Writes go through StripeCouponManager — the webhook's own sync — so the
 * discount ids are reused (no re-created discounts, promo codes kept), phases
 * of a schedule-managed subscription are rewritten with full discount lists,
 * the trial flag is forced on a trialing subscription's first phase (never
 * inferred), and every write is verified. Dry run by default; --apply writes.
 *
 * Expect one quiet webhook event per write: COUPON_CHANGED with no visible
 * change is silent (no ping, no Status Log row, no sheet write).
 */
import Stripe from "stripe";
import { StripeCouponManager, couponIdsOf, subscriptionDiscountParams } from "../lib/coupon-sync-stripe.js";
import { couponCodeFor, isManagedCoupon, verdictForSubscription } from "../lib/coupon-sync.js";
import { getPlanType, getBillingInterval } from "../lib/plans.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const testMode = args.includes("--test");
const only = args.includes("--sub") ? args[args.indexOf("--sub") + 1] : null;

const key = testMode ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY;
if (!key) {
  console.error(`${testMode ? "STRIPE_TEST_SECRET_KEY" : "STRIPE_SECRET_KEY"} missing`);
  process.exit(1);
}
const stripe = new Stripe(key, { apiVersion: "2025-08-27.basil" });
const manager = new StripeCouponManager(stripe, false); // used only with --apply
const STATUSES = new Set(["active", "trialing", "past_due"]);

const money = (cents: number | null) => (cents === null ? "?" : `$${(cents / 100).toFixed(2)}`);
const codes = (ids: string[]) => (ids.length ? ids.map(couponCodeFor).join("+") : "none");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row {
  sub: string;
  email: string;
  plan: string;
  coupons: string;
  action: string;
  before: number | null;
  after: number | null;
}
const rows: Row[] = [];
const counts: Record<string, number> = {};
const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);

async function previewTotal(
  subscriptionId: string,
  discounts?: ReturnType<typeof subscriptionDiscountParams>
): Promise<number> {
  const preview = await stripe.invoices.createPreview({
    subscription: subscriptionId,
    ...(discounts ? { discounts } : {}),
  });
  return preview.total;
}

async function listSubs(): Promise<Stripe.Subscription[]> {
  if (only) {
    return [await stripe.subscriptions.retrieve(only, { expand: ["discounts", "customer"] })];
  }
  const out: Stripe.Subscription[] = [];
  for (const status of ["active", "trialing", "past_due"] as const) {
    // Explicit pagination — the async iterator once silently stopped after page 1.
    let startingAfter: string | undefined;
    for (;;) {
      const page = await stripe.subscriptions.list({
        status,
        limit: 100,
        expand: ["data.discounts", "data.customer"],
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      out.push(...page.data);
      if (!page.has_more) break;
      startingAfter = page.data[page.data.length - 1]?.id;
      if (!startingAfter) break;
    }
  }
  return out;
}

function emailOf(sub: Stripe.Subscription): string {
  const c = sub.customer as Stripe.Customer | Stripe.DeletedCustomer | string;
  return typeof c === "object" && !("deleted" in c && c.deleted) ? (c as Stripe.Customer).email ?? "?" : "?";
}

async function handle(sub: Stripe.Subscription): Promise<void> {
  const couponIds = couponIdsOf(sub.discounts);
  const managed = couponIds.filter(isManagedCoupon);
  const priceId = sub.items.data[0]?.price?.id ?? "";
  const row: Row = {
    sub: sub.id,
    email: emailOf(sub),
    plan: "?",
    coupons: codes(couponIds),
    action: "",
    before: null,
    after: null,
  };
  const done = (action: string, bucket: string) => {
    row.action = action;
    rows.push(row);
    bump(bucket);
  };

  if (!STATUSES.has(sub.status)) return done(`skip — status ${sub.status}`, "skipped: status");
  if (managed.length !== 1) return; // out of scope: none (never grant) or already stacked

  let plan: string;
  let interval: "quarter" | "year";
  try {
    plan = getPlanType(priceId);
    interval = getBillingInterval(priceId);
  } catch {
    return done(`REFUSED — price ${priceId} not in plans.ts`, "refused");
  }
  row.plan = plan;
  if (interval === "year") return done("skip — annual (single-coupon model)", "skipped: annual");

  const verdict = verdictForSubscription(couponIds, plan, interval);
  if (verdict.kind !== "update" || verdict.change !== "add_partner") {
    const why =
      verdict.kind === "unmanaged"
        ? `unmanaged coupon ${verdict.couponId}`
        : verdict.kind === "update"
          ? `${verdict.change}, not a partner add — run the coupon audit`
          : verdict.kind;
    return done(`REFUSED — ${why}`, "refused");
  }
  const scheduled = !!sub.schedule;
  const action = `add ${codes(verdict.to.filter((c) => !managed.includes(c)))}${scheduled ? " (schedule phases)" : ""}`;

  try {
    row.before = await previewTotal(sub.id);
  } catch (err) {
    return done(`REFUSED — no invoice preview (${(err as Error).message.slice(0, 60)})`, "refused");
  }

  if (!scheduled) {
    // Simulated "after": the same preview with the new discount list. Read-only.
    try {
      row.after = await previewTotal(sub.id, subscriptionDiscountParams(sub.discounts, verdict.target));
    } catch (err) {
      return done(`REFUSED — simulated preview failed (${(err as Error).message.slice(0, 60)})`, "refused");
    }
    if (row.after !== row.before) return done(`ABORTED — ${action} would change the preview`, "aborted: preview change");
  }

  if (!apply) return done(`would ${action}`, "would add partner");

  const result = await manager.sync(sub.id, plan);
  if (!result.applied || result.destroyed || result.blockers.length) {
    return done(
      `🚨 WRITE PROBLEM — ${result.summary}${result.blockers.length ? `; ${result.blockers.join("; ")}` : ""}`,
      "write problem"
    );
  }
  row.after = await previewTotal(sub.id);
  if (row.after !== row.before) {
    if (!scheduled) {
      // Put the original discounts back (by id — nothing is re-created).
      await stripe.subscriptions.update(sub.id, {
        discounts: subscriptionDiscountParams(
          (await stripe.subscriptions.retrieve(sub.id, { expand: ["discounts"] })).discounts,
          couponIds
        ),
        proration_behavior: "none",
      });
      return done(`🚨 PREVIEW CHANGED after write — REVERTED to ${codes(couponIds)}`, "reverted");
    }
    return done(`🚨 PREVIEW CHANGED after schedule write — fix by hand (was ${codes(couponIds)} on every phase)`, "write problem");
  }
  await sleep(400); // gentle on the webhook: one COUPON_CHANGED event per write
  return done(`added — ${action}`, "added partner");
}

async function main(): Promise<void> {
  console.log(`${apply ? "APPLY" : "DRY RUN"} · ${testMode ? "TEST" : "LIVE"} mode${only ? ` · ${only}` : ""}\n`);
  const subs = await listSubs();
  console.log(`scanned ${subs.length} subscription(s)`);
  let inScope = 0;
  for (const sub of subs) {
    if (couponIdsOf(sub.discounts).filter(isManagedCoupon).length === 1) inScope += 1;
    await handle(sub);
  }
  console.log(`${inScope} carry exactly one managed Pepperstone coupon\n`);

  const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
  console.log(
    `${pad("subscription", 30)} ${pad("email", 32)} ${pad("plan", 12)} ${pad("coupons", 18)} ${pad("preview", 20)} action`
  );
  for (const r of rows) {
    const preview = r.before === null ? "-" : `${money(r.before)} → ${r.after === null ? "(after write)" : money(r.after)}`;
    console.log(`${pad(r.sub, 30)} ${pad(r.email, 32)} ${pad(r.plan, 12)} ${pad(r.coupons, 18)} ${pad(preview, 20)} ${r.action}`);
  }
  console.log("\nSummary:");
  for (const [k, v] of Object.entries(counts).sort()) console.log(`  ${k}: ${v}`);
  if (!apply) console.log("\nDry run — nothing written. Re-run with --apply to add the partners.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
