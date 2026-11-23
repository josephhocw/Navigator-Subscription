// =============================================================================
// Coupon sync — the Stripe half.
//
// `coupon-sync.ts` holds the decision logic and knows nothing about Stripe.
// This file drives the API: read the subscription (and its schedule), ask the
// planner what the coupons should be, write them back, then VERIFY.
//
// Two rules for every write here:
//
//   1. Existing discounts are resent BY ID (`{ discount: "di_…" }`), never
//      re-created from their coupon. Re-creating a `duration: once` coupon such
//      as EARLY10 would grant it again, and re-creating any discount drops the
//      promotion code it was redeemed with and resets its start date.
//
//   2. A phase write resends every phase's FULL discount list (pair + extras).
//      Omitting `discounts` strips every coupon off the live subscription the
//      moment it lands (proven in test mode, 2026-08-07). A phase discount can
//      arrive as a bare reference `{ discount: "di_…", coupon: null }` (portal-
//      created schedules); it is resolved through the subscription's own
//      discounts and resent as that same reference.
//
// The verify step is not optional: this module is the thing writing
// discounts, so it is also the thing that must prove it didn't destroy one.
// =============================================================================

import type Stripe from "stripe";
import { getPlanType, getBillingInterval } from "./plans.js";
import type { BillingInterval } from "./annual-pricing.js";
import { flagIsDryRun } from "./telegram-groups.js";
import {
  buildPhaseCouponPlan,
  couponCodeFor,
  describeUpdate,
  desiredCouponForPlan,
  isManagedCoupon,
  verdictForSubscription,
  type PhaseCouponState,
} from "./coupon-sync.js";
import type { ShortfallOutcome, ShortfallRefunder } from "./coupon-shortfall-stripe.js";

function intervalFromPrice(
  price: string | Stripe.Price | Stripe.DeletedPrice | null | undefined
): BillingInterval {
  const id = typeof price === "string" ? price : price?.id;
  if (!id) return "quarter";
  try {
    return getBillingInterval(id);
  } catch {
    return "quarter";
  }
}

export interface CouponSyncResult {
  /** Did we actually write to Stripe? False in dry-run and when nothing changed. */
  applied: boolean;
  dryRun: boolean;
  route: "subscription" | "schedule" | "none";
  /** Plain-text summary for the console line, Status Log and ping. */
  summary: string;
  /** Things we deliberately refused to touch, or a post-write mismatch. */
  blockers: string[];
  /** A discount disappeared as a result of our write — always a 🚨. */
  destroyed: boolean;
  /**
   * Set only when a refund of the coupon shortfall was asked for AND a live
   * write newly attached the coupon that applies to the new plan: what the
   * refunder did (see coupon-shortfall-stripe.ts).
   */
  shortfall?: ShortfallOutcome;
}

export interface CouponSyncOptions {
  /**
   * The immediate plan-change path only (upgrade / switch). The portal invoices
   * the change before any coupon write can land, so if this sync had to ADD the
   * coupon that applies to the new plan, the proration charge went out without
   * it; refund that shortfall. `eventCreated` anchors the invoice search.
   * With the quarterly pair attached this never fires — it is the backstop.
   */
  refundShortfall?: { eventCreated: Date };
}

/**
 * The seam the lifecycle depends on. Mirrors TradingViewGranter /
 * TelegramGroupRemover: injected, faked in tests, Noop when unconfigured.
 */
export interface CouponManager {
  readonly configured: boolean;
  /**
   * Bring the Pepperstone coupons in line with `newPlanType`.
   *
   * `newPlanType` is the plan the subscriber is moving TO. For a scheduled
   * downgrade the subscription itself hasn't moved yet — the schedule's phases
   * carry the target — so the planner reads the phases rather than this value.
   */
  sync(
    subscriptionId: string,
    newPlanType: string,
    opts?: CouponSyncOptions
  ): Promise<CouponSyncResult>;
}

export class NoopCouponManager implements CouponManager {
  readonly configured = false;
  async sync(): Promise<CouponSyncResult> {
    return {
      applied: false,
      dryRun: true,
      route: "none",
      summary: "coupon sync not configured",
      blockers: [],
      destroyed: false,
    };
  }
}

/** Anything other than an explicit "false" keeps this in report-only mode. */
export function couponSyncIsDryRun(env = process.env): boolean {
  return flagIsDryRun("COUPON_SYNC_DRY_RUN", env);
}

function planFromPrice(
  // A schedule phase item can report a DeletedPrice, which carries only an id.
  price: string | Stripe.Price | Stripe.DeletedPrice | null | undefined
): string | null {
  const id = typeof price === "string" ? price : price?.id;
  if (!id) return null;
  try {
    return getPlanType(id);
  } catch {
    return null; // unrecognised price — the planner treats this as a blocker
  }
}

/** Coupon id of one expanded discount (basil API: `discount.coupon`). */
function couponIdOfDiscount(d: string | Stripe.Discount | null | undefined): string | null {
  if (!d || typeof d === "string") return null;
  const coupon = (d as { coupon?: string | Stripe.Coupon | null }).coupon;
  return typeof coupon === "string" ? coupon : coupon?.id ?? null;
}

export function couponIdsOf(
  discounts: Array<string | Stripe.Discount> | null | undefined
): string[] {
  const out: string[] = [];
  for (const d of discounts ?? []) {
    // Unexpanded: we can't identify it, so surface the raw id as an unmanaged
    // coupon (which blocks) rather than silently dropping it from a rewrite.
    const id = typeof d === "string" ? d : couponIdOfDiscount(d);
    if (id) out.push(id);
  }
  return out;
}

type DiscountParam = { coupon: string } | { discount: string } | { promotion_code: string };

/**
 * The `discounts` param for a subscription update that leaves the subscription
 * carrying exactly `targetCouponIds`, in that order. A coupon already attached
 * is resent as its existing discount id; only a missing one is created.
 */
export function subscriptionDiscountParams(
  discounts: Array<string | Stripe.Discount> | null | undefined,
  targetCouponIds: string[]
): DiscountParam[] {
  const existing = (discounts ?? []).filter((d): d is Stripe.Discount => typeof d !== "string");
  const used = new Set<string>();
  return targetCouponIds.map((couponId) => {
    const match = existing.find((d) => couponIdOfDiscount(d) === couponId && !used.has(d.id));
    if (match) {
      used.add(match.id);
      return { discount: match.id };
    }
    return { coupon: couponId };
  });
}

/** One phase discount: what coupon it is, and how to resend it unchanged. */
interface PhaseEntry {
  couponId: string;
  param: DiscountParam;
}

function phaseEntriesOf(
  phase: Stripe.SubscriptionSchedule.Phase,
  subDiscounts: Array<string | Stripe.Discount> | null | undefined
): PhaseEntry[] {
  const byDiscountId = new Map<string, string>();
  for (const d of subDiscounts ?? []) {
    const cid = couponIdOfDiscount(d);
    if (cid && typeof d !== "string") byDiscountId.set(d.id, cid);
  }
  const out: PhaseEntry[] = [];
  for (const raw of phase.discounts ?? []) {
    const e = raw as {
      coupon?: string | Stripe.Coupon | null;
      discount?: string | Stripe.Discount | null;
      promotion_code?: string | Stripe.PromotionCode | null;
    };
    const couponRef = typeof e.coupon === "string" ? e.coupon : e.coupon?.id ?? null;
    const discountId = typeof e.discount === "string" ? e.discount : e.discount?.id ?? null;
    const promoId = typeof e.promotion_code === "string" ? e.promotion_code : e.promotion_code?.id ?? null;

    const couponId =
      couponRef ??
      (e.discount && typeof e.discount !== "string" ? couponIdOfDiscount(e.discount) : null) ??
      (discountId ? byDiscountId.get(discountId) ?? null : null) ??
      // Unresolvable reference: keep its id so the planner blocks on it and
      // the write resends it untouched.
      discountId ??
      promoId;
    if (!couponId) continue;

    const param: DiscountParam = discountId
      ? { discount: discountId }
      : promoId && !couponRef
        ? { promotion_code: promoId }
        : { coupon: couponId };
    out.push({ couponId, param });
  }
  return out;
}

/** Resend a phase's planned coupons, reusing the phase's own entries where it had them. */
function phaseDiscountParams(entries: PhaseEntry[], couponIds: string[]): DiscountParam[] {
  const used = new Set<number>();
  return couponIds.map((couponId) => {
    const i = entries.findIndex((e, idx) => e.couponId === couponId && !used.has(idx));
    if (i >= 0) {
      used.add(i);
      return entries[i].param;
    }
    return { coupon: couponId };
  });
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const A = new Set(a);
  const B = new Set(b);
  return A.size === B.size && [...A].every((x) => B.has(x));
};
const codes = (ids: readonly string[]) => (ids.length ? ids.map(couponCodeFor).join("+") : "none");

export class StripeCouponManager implements CouponManager {
  readonly configured = true;

  constructor(
    private readonly stripe: Stripe,
    private readonly dryRun: boolean = couponSyncIsDryRun(),
    // Refunds the coupon shortfall on an immediate plan change. Null = never
    // (operator scripts); the webhook injects the real one.
    private readonly shortfall: ShortfallRefunder | null = null
  ) {}

  async sync(
    subscriptionId: string,
    newPlanType: string,
    opts?: CouponSyncOptions
  ): Promise<CouponSyncResult> {
    const sub = await this.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["discounts"],
    });
    const subCouponIds = couponIdsOf(sub.discounts);
    const scheduleId = typeof sub.schedule === "string" ? sub.schedule : sub.schedule?.id;

    return scheduleId
      ? this.syncSchedule(sub, scheduleId, subCouponIds)
      : this.syncSubscription(sub, newPlanType, subCouponIds, opts);
  }

  // ---------------------------------------------------------------------------
  // No schedule attached — the subscription's own discounts.
  // ---------------------------------------------------------------------------
  private async syncSubscription(
    sub: Stripe.Subscription,
    newPlanType: string,
    subCouponIds: string[],
    opts?: CouponSyncOptions
  ): Promise<CouponSyncResult> {
    const price = sub.items.data[0]?.price;
    const interval = intervalFromPrice(price);
    const verdict = verdictForSubscription(subCouponIds, newPlanType, interval);

    switch (verdict.kind) {
      case "no_coupon":
        return this.result("subscription", false, "no coupon attached — nothing to sync");
      case "correct":
        return this.result(
          "subscription",
          false,
          `${codes(verdict.couponIds)} already correct for ${newPlanType}`
        );
      case "unmanaged":
        return this.result(
          "subscription",
          false,
          `coupon ${verdict.couponId} is not managed — left untouched`,
          [`unmanaged coupon ${verdict.couponId}`]
        );
      case "unknown_plan":
        return this.result(
          "subscription",
          false,
          `plan "${verdict.planType}" not recognised — coupon left untouched`,
          [`unknown plan ${verdict.planType}`]
        );
      case "update":
        break;
    }

    const line = describeUpdate(verdict, newPlanType);
    if (this.dryRun) {
      return this.result("subscription", false, `dry run — would apply ${line}`);
    }

    await this.stripe.subscriptions.update(sub.id, {
      discounts: subscriptionDiscountParams(sub.discounts, verdict.target),
      // Never re-invoice the current period for a coupon correction.
      proration_behavior: "none",
    });

    const check = await this.verifyAfterWrite(sub.id, verdict.target);
    const result = this.result(
      "subscription",
      true,
      check.destroyed ? `${line} — BUT THE DISCOUNT IS NOW GONE` : line,
      check.mismatch ? [check.mismatch] : [],
      check.destroyed
    );

    // Backstop: if this write had to ADD the coupon that applies to the new
    // plan, the plan-change invoice was charged without it — refund the gap.
    // With the pair already on, nothing is added and this never runs.
    const applicable = desiredCouponForPlan(newPlanType, interval);
    if (
      opts?.refundShortfall &&
      this.shortfall &&
      !check.destroyed &&
      applicable &&
      verdict.target.includes(applicable) &&
      !subCouponIds.includes(applicable)
    ) {
      try {
        result.shortfall = await this.shortfall.refund({
          subscriptionId: sub.id,
          previousCouponIds: verdict.from,
          addedCouponId: applicable,
          newPriceId: price?.id ?? "",
          newPriceUnitAmount: price?.unit_amount ?? null,
          eventCreated: opts.refundShortfall.eventCreated,
        });
      } catch (err) {
        // The refunder promises not to throw; this is the belt to its braces.
        result.shortfall = {
          kind: "failed",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Schedule attached — the scheduled-downgrade path.
  //
  // Every phase is resent in full, discounts included. Omitting a phase's
  // discounts wipes the coupons off the live subscription instantly, so there
  // is no such thing as a partial phase write here.
  // ---------------------------------------------------------------------------
  private async syncSchedule(
    sub: Stripe.Subscription,
    scheduleId: string,
    subCouponIds: string[]
  ): Promise<CouponSyncResult> {
    const schedule = await this.stripe.subscriptionSchedules.retrieve(scheduleId);
    const phases = schedule.phases ?? [];
    if (phases.length === 0) {
      return this.result("schedule", false, "schedule has no phases — nothing to sync");
    }

    // A portal-created schedule can report trial_end: null on the phase that IS
    // the trial, so the flag is never inferred from the phase. A currently
    // trialing subscription's first phase is its trial — the same rule
    // shiftPhaseBoundary relies on.
    const isTrialing = sub.status === "trialing";

    const entries = phases.map((p) => phaseEntriesOf(p, sub.discounts));
    const states: PhaseCouponState[] = phases.map((p, i) => ({
      planType: planFromPrice(p.items?.[0]?.price),
      couponIds: entries[i].map((e) => e.couponId),
      interval: intervalFromPrice(p.items?.[0]?.price),
      isTrial: isTrialing && i === 0,
    }));

    const plan = buildPhaseCouponPlan(states, subCouponIds);

    if (!plan.changed) {
      const why = plan.blockers.length
        ? `no change — ${plan.blockers.join("; ")}`
        : "coupons already match every phase";
      return this.result("schedule", false, why, plan.blockers);
    }

    const summary = plan.notes.join("; ");
    if (this.dryRun) {
      return this.result("schedule", false, `dry run — would apply ${summary}`, plan.blockers);
    }

    await this.stripe.subscriptionSchedules.update(scheduleId, {
      phases: phases.map((p, i) => ({
        start_date: p.start_date,
        end_date: p.end_date,
        proration_behavior:
          (p.proration_behavior ??
            "none") as Stripe.SubscriptionScheduleUpdateParams.Phase.ProrationBehavior,
        items: (p.items ?? []).map((item) => ({
          price: typeof item.price === "string" ? item.price : item.price?.id,
          quantity: item.quantity ?? 1,
        })) as Stripe.SubscriptionScheduleUpdateParams.Phase.Item[],
        // ALWAYS explicit and complete — see the phase-write trap.
        discounts: phaseDiscountParams(entries[i], plan.phaseCouponIds[i]),
        // Forced, never inferred: the 2026-08-03 incident ended two live trials
        // because a rewrite described the trial phase as billable.
        ...(isTrialing && i === 0 ? { trial: true } : {}),
      })),
    });

    // The live subscription follows the CURRENT phase's discounts.
    const check = await this.verifyAfterWrite(sub.id, plan.phaseCouponIds[0]);
    // The write must not have ended a trial either — same failure mode, same check.
    const after = await this.stripe.subscriptions.retrieve(sub.id);
    const endedTrial = isTrialing && after.status !== "trialing";

    const blockers = [...plan.blockers];
    if (check.mismatch) blockers.push(check.mismatch);
    if (endedTrial) {
      blockers.push(
        `🚨 subscription is now ${after.status} — THE TRIAL WAS ENDED; void any invoice raised and restore it`
      );
    }

    return this.result(
      "schedule",
      true,
      check.destroyed ? `${summary} — BUT THE DISCOUNT IS NOW GONE` : summary,
      blockers,
      check.destroyed || endedTrial
    );
  }

  /**
   * Post-write check: did the subscription lose its Pepperstone discount, or
   * end up with a different set than we wrote?
   *
   * This is the specific catastrophe this module can cause, so it is verified
   * on every write rather than trusted.
   */
  private async verifyAfterWrite(
    subscriptionId: string,
    expected: string[]
  ): Promise<{ destroyed: boolean; mismatch: string | null }> {
    try {
      const after = await this.stripe.subscriptions.retrieve(subscriptionId, {
        expand: ["discounts"],
      });
      const ids = couponIdsOf(after.discounts);
      const destroyed = ids.filter(isManagedCoupon).length === 0;
      const mismatch = sameSet(ids, expected)
        ? null
        : `after the write the subscription carries ${codes(ids)}, expected ${codes(expected)}`;
      return { destroyed, mismatch };
    } catch {
      // Can't prove it's fine, so don't claim it is.
      return { destroyed: true, mismatch: "could not re-read the subscription after the write" };
    }
  }

  private result(
    route: CouponSyncResult["route"],
    applied: boolean,
    summary: string,
    blockers: string[] = [],
    destroyed = false
  ): CouponSyncResult {
    return { applied, dryRun: this.dryRun, route, summary, blockers, destroyed };
  }
}
