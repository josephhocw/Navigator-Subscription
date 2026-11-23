// =============================================================================
// Coupon sync — keep the Pepperstone discount matched to the plan tier.
//
// The Pepperstone discount is a fixed amount per tier, not a percentage:
//   NAV21 (gcUCHGHv)  $21/qtr off  — single-market plans (SG/US/HK/FXMC)
//   NAV30 (7imb0DBR)  $30/qtr off  — combos + All Markets
//   NAV70             $70/yr  off  — single-market annual
//   NAV100            $100/yr off  — combo + All Markets annual
//
// -----------------------------------------------------------------------------
// QUARTERLY: BOTH TIER COUPONS ARE ALWAYS ATTACHED (since 2026-11-23)
// -----------------------------------------------------------------------------
// NAV21 is product-restricted (Stripe `applies_to`) to the four single-market
// products and NAV30 to the four combo/All Markets products. So a quarterly
// Pepperstone subscriber carries BOTH, and Stripe applies whichever one matches
// the product being charged. A plan change needs no coupon write at all.
//
// Why: the old model SWAPPED the coupon after a plan change. The customer
// portal charges an upgrade's proration invoice in the same request that
// changes the plan, so the swap always landed too late — live case 2026-11-23,
// HK + NAV21 → All Markets was billed at list price and overpaid $29.88.
// With the pair attached, the upgrade invoice carries the right discount on
// its own (verified in test mode with a test clock: "Remaining time on All
// Markets (with $30.00 off)").
//
// ANNUAL: NAV70 / NAV100 carry no product restriction, so the pair model cannot
// work there (both would apply). Annual keeps the single-coupon swap by tier.
// Annual prices share the quarterly PRODUCTS, so a quarterly coupon left on an
// annual subscription would also bite — an interval change replaces the set.
//
// Extras: EARLY10 ("Early sign-up 10% (first quarter)", 10% once) may sit
// beside the pair and is always kept AFTER it. Any other coupon (SK50, the
// family discount, a test 100%) is not ours and blocks the sync.
//
// The sync still NEVER grants: someone with no Pepperstone coupon gets none.
// Adding the missing partner to someone who has one is healing that grant.
//
// -----------------------------------------------------------------------------
// THE PHASE-WRITE TRAP (verified in test mode, 2026-08-07)
// -----------------------------------------------------------------------------
// Creating a schedule from a subscription COPIES the subscription's discounts
// into the phases. But rewriting a schedule's phases WITHOUT resending
// `discounts` strips every coupon from the LIVE SUBSCRIPTION immediately —
// not at the phase flip, at the moment of the write.
//
// So any code that touches phases MUST resend every phase's full discount list
// (pair + extras). `buildPhaseCouponPlan` never emits a phase without one.
// =============================================================================

import { parsePlanType, NAV70_COUPON_ID, NAV100_COUPON_ID } from "./plans.js";
import type { BillingInterval } from "./annual-pricing.js";

/** Coupon IDs this module is allowed to move. Anything else is left alone. */
export const NAV21_COUPON_ID = "gcUCHGHv";
export const NAV30_COUPON_ID = "7imb0DBR";

/** "Early sign-up 10% (first quarter)" — 10% off, duration once. */
export const EARLY10_COUPON_ID = "EARLY10";

/** Attached to every quarterly Pepperstone subscriber, in this order. */
export const QUARTERLY_PEPPERSTONE_PAIR: readonly string[] = [NAV21_COUPON_ID, NAV30_COUPON_ID];

/** Short code per managed coupon, for pings and the Status Log. */
export const MANAGED_COUPON_CODES: Record<string, string> = {
  [NAV21_COUPON_ID]: "NAV21",
  [NAV30_COUPON_ID]: "NAV30",
  [NAV70_COUPON_ID]: "NAV70",
  [NAV100_COUPON_ID]: "NAV100",
};

/**
 * Unmanaged coupons allowed to sit beside the Pepperstone coupons. The sync
 * keeps them (after the managed ones) instead of refusing. Deliberately a
 * short allowlist: an unknown coupon still blocks.
 */
export const STACKABLE_EXTRA_COUPON_IDS: ReadonlySet<string> = new Set([EARLY10_COUPON_ID]);

export function isManagedCoupon(couponId: string | null | undefined): boolean {
  return !!couponId && couponId in MANAGED_COUPON_CODES;
}

export function isStackableExtra(couponId: string | null | undefined): boolean {
  return !!couponId && STACKABLE_EXTRA_COUPON_IDS.has(couponId);
}

export function couponCodeFor(couponId: string): string {
  return MANAGED_COUPON_CODES[couponId] ?? couponId;
}

const codes = (ids: readonly string[]) => (ids.length ? ids.map(couponCodeFor).join("+") : "none");

/**
 * Which Pepperstone coupon actually APPLIES to this plan (the one Stripe will
 * take off the invoice)?
 *
 * Returns null for a plan string we don't recognise. Callers must treat null as
 * "do nothing and tell Joseph" — never as "no coupon". A typo'd plan cell must
 * not be able to strip a real discount.
 */
export function desiredCouponForPlan(
  planType: string,
  interval: BillingInterval = "quarter"
): string | null {
  const { category } = parsePlanType(planType);
  if (category === "single") return interval === "year" ? NAV70_COUPON_ID : NAV21_COUPON_ID;
  if (category === "combo" || category === "all") {
    return interval === "year" ? NAV100_COUPON_ID : NAV30_COUPON_ID;
  }
  return null; // "unknown"
}

/**
 * Which managed coupons should be ATTACHED to a Pepperstone subscriber on this
 * plan + interval? Quarterly: the pair, whatever the plan. Annual: the single
 * coupon for the tier. Null for an unrecognised plan.
 */
export function desiredManagedCoupons(
  planType: string,
  interval: BillingInterval = "quarter"
): string[] | null {
  const applicable = desiredCouponForPlan(planType, interval);
  if (applicable === null) return null;
  return interval === "year" ? [applicable] : [...QUARTERLY_PEPPERSTONE_PAIR];
}

/**
 * Does this coupon reduce a charge for this plan? Mirrors the Stripe
 * `applies_to` restriction on NAV21 / NAV30 (by plan tier, so it holds for the
 * annual prices too — they share the quarterly products). Every other coupon
 * is unrestricted.
 */
export function couponAppliesToPlan(couponId: string, planType: string | null): boolean {
  if (couponId !== NAV21_COUPON_ID && couponId !== NAV30_COUPON_ID) return true;
  if (!planType) return false;
  const { category } = parsePlanType(planType);
  if (couponId === NAV21_COUPON_ID) return category === "single";
  return category === "combo" || category === "all";
}

/** The billing interval a managed coupon belongs to. */
function couponInterval(couponId: string): BillingInterval | null {
  if (couponId === NAV21_COUPON_ID || couponId === NAV30_COUPON_ID) return "quarter";
  if (couponId === NAV70_COUPON_ID || couponId === NAV100_COUPON_ID) return "year";
  return null;
}

const uniq = (ids: string[]) => [...new Set(ids)];
const sameSet = (a: readonly string[], b: readonly string[]) => {
  const A = new Set(a);
  const B = new Set(b);
  return A.size === B.size && [...A].every((x) => B.has(x));
};

// -----------------------------------------------------------------------------
// Verdict for the subscription-level discounts (no schedule attached)
// -----------------------------------------------------------------------------

export type CouponVerdict =
  /** No Pepperstone coupon attached — this module never GRANTS one. */
  | { kind: "no_coupon" }
  /** A coupon we don't manage and can't stack beside (e.g. SK50). Never touched. */
  | { kind: "unmanaged"; couponId: string }
  /** Plan string didn't parse — do nothing, ping. */
  | { kind: "unknown_plan"; planType: string }
  /** Already the right set (order doesn't matter to Stripe's maths). */
  | { kind: "correct"; couponIds: string[] }
  /**
   * Rewrite the discounts to `target` = managed coupons `to` then `extras`.
   *   add_partner      — one of the quarterly pair was missing
   *   interval_switch  — the managed coupons belong to the other interval
   *   swap             — same interval, wrong coupon (annual tier change)
   */
  | {
      kind: "update";
      change: "add_partner" | "interval_switch" | "swap";
      from: string[];
      to: string[];
      extras: string[];
      target: string[];
    };

export function verdictForSubscription(
  couponIds: string[],
  planType: string,
  interval: BillingInterval = "quarter"
): CouponVerdict {
  if (couponIds.length === 0) return { kind: "no_coupon" };

  const blocked = couponIds.filter((c) => !isManagedCoupon(c) && !isStackableExtra(c));
  if (blocked.length > 0) {
    return { kind: "unmanaged", couponId: blocked.length === 1 && couponIds.length === 1 ? blocked[0] : couponIds.join("+") };
  }

  const managed = uniq(couponIds.filter(isManagedCoupon));
  const extras = couponIds.filter(isStackableExtra);
  // Only extras (EARLY10 alone) — not a Pepperstone subscriber. Never grant.
  if (managed.length === 0) return { kind: "no_coupon" };

  const desired = desiredManagedCoupons(planType, interval);
  if (desired === null) return { kind: "unknown_plan", planType };
  if (sameSet(managed, desired)) return { kind: "correct", couponIds: [...couponIds] };

  const change = managed.every((c) => couponInterval(c) !== interval)
    ? "interval_switch"
    : managed.every((c) => desired.includes(c))
      ? "add_partner"
      : "swap";

  return { kind: "update", change, from: managed, to: desired, extras, target: [...desired, ...extras] };
}

/** One-line description of an update verdict for pings and logs. */
export function describeUpdate(v: Extract<CouponVerdict, { kind: "update" }>, planType: string): string {
  const verb = v.change === "add_partner" ? "added partner" : v.change === "interval_switch" ? "interval switch" : "swap";
  const extra = v.extras.length ? ` (kept ${v.extras.join(", ")})` : "";
  return `${codes(v.from)} → ${codes(v.to)} for ${planType} — ${verb}${extra}`;
}

// -----------------------------------------------------------------------------
// Phase planning (the scheduled-downgrade path)
// -----------------------------------------------------------------------------

/** One schedule phase, reduced to what coupon sync needs to reason about. */
export interface PhaseCouponState {
  /** Plan the phase charges for, resolved from its price ID. */
  planType: string | null;
  /** Coupon IDs currently on the phase (an unresolvable discount ref shows as its own id). */
  couponIds: string[];
  /** Billing interval this phase charges at. Defaults to quarterly. */
  interval?: BillingInterval;
  /**
   * Is this the trial phase? A trial phase raises no invoice, so the coupon on
   * it is cosmetic and gets carried through verbatim rather than tier-matched.
   */
  isTrial?: boolean;
}

export interface PhaseCouponPlan {
  /** Coupon IDs to write for each phase, in order. Always explicit — an empty
   *  array means "deliberately no discount", never "leave it alone", because
   *  Stripe has no "leave it alone" for a phase write. */
  phaseCouponIds: string[][];
  /** Human-readable per-phase notes for the ping / Status Log. */
  notes: string[];
  /** Did anything actually change? */
  changed: boolean;
  /** Something we refuse to act on — populated for unknown plans / unmanaged coupons. */
  blockers: string[];
}

/**
 * Decide the coupons for every phase of a schedule.
 *
 * Rules, per phase:
 *   - an unmanaged, non-stackable coupon on the phase or the subscription
 *                                        -> keep it verbatim, record a blocker
 *   - no Pepperstone coupon on the phase or the subscription
 *                                        -> keep what it has (never grant)
 *   - trial phase                        -> verbatim (adopting the sub's
 *                                           coupons if the phase lost them)
 *   - phase plan doesn't parse           -> verbatim, record a blocker
 *   - otherwise                          -> desired managed set for THAT
 *                                           phase's plan + interval, then the
 *                                           phase's extras
 *
 * A phase that lost its discounts while the subscription still carries a
 * Pepperstone coupon gets the right set back rather than treating the empty
 * list as intent.
 */
export function buildPhaseCouponPlan(
  phases: PhaseCouponState[],
  subscriptionCouponIds: string[]
): PhaseCouponPlan {
  const subManaged = uniq(subscriptionCouponIds.filter(isManagedCoupon));
  const subBlocked = subscriptionCouponIds.find((c) => !isManagedCoupon(c) && !isStackableExtra(c));

  const phaseCouponIds: string[][] = [];
  const notes: string[] = [];
  const blockers: string[] = [];
  let changed = false;

  phases.forEach((phase, i) => {
    const blocked = phase.couponIds.find((c) => !isManagedCoupon(c) && !isStackableExtra(c));
    const managed = uniq(phase.couponIds.filter(isManagedCoupon));
    const extras = phase.couponIds.filter(isStackableExtra);

    if (blocked || subBlocked) {
      phaseCouponIds.push([...phase.couponIds]);
      blockers.push(`phase ${i}: unmanaged coupon ${blocked ?? subBlocked} — left untouched`);
      return;
    }

    if (managed.length === 0 && subManaged.length === 0) {
      // No Pepperstone discount anywhere. Nothing to preserve, nothing to grant.
      phaseCouponIds.push([...phase.couponIds]);
      return;
    }

    // A trial phase never invoices, so its coupons have no money effect. Carry
    // them through as-is (never omit — see the phase-write trap at the top).
    if (phase.isTrial) {
      phaseCouponIds.push(managed.length ? [...phase.couponIds] : [...subManaged, ...extras]);
      return;
    }

    if (!phase.planType) {
      phaseCouponIds.push([...phase.couponIds]);
      blockers.push(`phase ${i}: unrecognised price — left untouched`);
      return;
    }

    const desired = desiredManagedCoupons(phase.planType, phase.interval ?? "quarter");
    if (desired === null) {
      phaseCouponIds.push([...phase.couponIds]);
      blockers.push(`phase ${i}: unknown plan ${phase.planType} — left untouched`);
      return;
    }

    phaseCouponIds.push([...desired, ...extras]);
    if (!sameSet(managed, desired)) {
      changed = true;
      notes.push(
        managed.length
          ? `phase ${i} (${phase.planType}): ${codes(managed)} → ${codes(desired)}`
          : `phase ${i} (${phase.planType}): restored ${codes(desired)}`
      );
    }
  });

  return { phaseCouponIds, notes, changed, blockers };
}
