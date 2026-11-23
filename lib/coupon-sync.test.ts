import { describe, it, expect } from "vitest";
import {
  NAV21_COUPON_ID,
  NAV30_COUPON_ID,
  EARLY10_COUPON_ID,
  QUARTERLY_PEPPERSTONE_PAIR,
  desiredCouponForPlan,
  desiredManagedCoupons,
  couponAppliesToPlan,
  verdictForSubscription,
  buildPhaseCouponPlan,
  isManagedCoupon,
  isStackableExtra,
  type PhaseCouponState,
} from "./coupon-sync.js";

const SK50 = "zqIA0zDQ"; // LEOW SUI KIANG's personal 50%-off-forever deal
const FAMILY = "hehDwf2D"; // Family Discount – Second User (30%)
const PAIR = [NAV21_COUPON_ID, NAV30_COUPON_ID];

describe("desiredCouponForPlan (the coupon that actually applies)", () => {
  it("NAV21 on every single-market plan", () => {
    for (const plan of ["SG", "US", "HK", "FXMC"]) {
      expect(desiredCouponForPlan(plan)).toBe(NAV21_COUPON_ID);
    }
  });

  it("NAV30 on combos and All Markets", () => {
    for (const plan of ["US_HK", "US_SG_FXMC", "HK_SG_FXMC", "ALL_MARKETS"]) {
      expect(desiredCouponForPlan(plan)).toBe(NAV30_COUPON_ID);
    }
  });

  it("returns null for an unrecognised plan rather than guessing", () => {
    expect(desiredCouponForPlan("HK ")).toBeNull();
    expect(desiredCouponForPlan("NONSENSE")).toBeNull();
  });
});

describe("desiredManagedCoupons (what should be ATTACHED)", () => {
  it("quarterly: the NAV21 + NAV30 pair on every plan — each is product-restricted", () => {
    expect(QUARTERLY_PEPPERSTONE_PAIR).toEqual(PAIR);
    for (const plan of ["SG", "HK", "US_HK", "ALL_MARKETS"]) {
      expect(desiredManagedCoupons(plan, "quarter")).toEqual(PAIR);
    }
  });

  it("annual: a single coupon by tier — NAV70/NAV100 are not product-restricted", () => {
    expect(desiredManagedCoupons("HK", "year")).toEqual(["NAV70"]);
    expect(desiredManagedCoupons("ALL_MARKETS", "year")).toEqual(["NAV100"]);
  });

  it("unknown plan → null", () => {
    expect(desiredManagedCoupons("HK ", "quarter")).toBeNull();
  });
});

describe("couponAppliesToPlan", () => {
  it("mirrors the Stripe product restrictions on NAV21 / NAV30", () => {
    expect(couponAppliesToPlan(NAV21_COUPON_ID, "HK")).toBe(true);
    expect(couponAppliesToPlan(NAV21_COUPON_ID, "ALL_MARKETS")).toBe(false);
    expect(couponAppliesToPlan(NAV30_COUPON_ID, "HK")).toBe(false);
    expect(couponAppliesToPlan(NAV30_COUPON_ID, "US_HK")).toBe(true);
  });

  it("unrestricted coupons apply everywhere", () => {
    expect(couponAppliesToPlan("NAV70", "ALL_MARKETS")).toBe(true);
    expect(couponAppliesToPlan(EARLY10_COUPON_ID, "HK")).toBe(true);
    expect(couponAppliesToPlan(SK50, "US")).toBe(true);
  });
});

describe("verdictForSubscription", () => {
  it("does nothing when there is no coupon — it never grants one", () => {
    expect(verdictForSubscription([], "US")).toEqual({ kind: "no_coupon" });
  });

  it("an extra alone (EARLY10, no Pepperstone coupon) is not a grant", () => {
    expect(verdictForSubscription([EARLY10_COUPON_ID], "US")).toEqual({ kind: "no_coupon" });
  });

  it("the pair already attached → correct, no write (either order)", () => {
    expect(verdictForSubscription(PAIR, "ALL_MARKETS")).toEqual({ kind: "correct", couponIds: PAIR });
    expect(verdictForSubscription([NAV30_COUPON_ID, NAV21_COUPON_ID], "HK").kind).toBe("correct");
  });

  it("the pair plus EARLY10 → correct", () => {
    expect(verdictForSubscription([...PAIR, EARLY10_COUPON_ID], "HK").kind).toBe("correct");
  });

  it("NAV21 alone → add NAV30 (healing an existing grant)", () => {
    expect(verdictForSubscription([NAV21_COUPON_ID], "HK")).toEqual({
      kind: "update",
      change: "add_partner",
      from: [NAV21_COUPON_ID],
      to: PAIR,
      extras: [],
      target: PAIR,
    });
  });

  it("NAV30 alone on a single-market plan → add NAV21", () => {
    expect(verdictForSubscription([NAV30_COUPON_ID], "US")).toMatchObject({
      kind: "update",
      change: "add_partner",
      target: PAIR,
    });
  });

  it("keeps EARLY10 AFTER the managed pair", () => {
    expect(verdictForSubscription([EARLY10_COUPON_ID, NAV30_COUPON_ID], "ALL_MARKETS")).toMatchObject({
      kind: "update",
      change: "add_partner",
      extras: [EARLY10_COUPON_ID],
      target: [...PAIR, EARLY10_COUPON_ID],
    });
  });

  it("quarterly coupons on an annual subscription → replace with the annual coupon", () => {
    expect(verdictForSubscription(PAIR, "ALL_MARKETS", "year")).toEqual({
      kind: "update",
      change: "interval_switch",
      from: PAIR,
      to: ["NAV100"],
      extras: [],
      target: ["NAV100"],
    });
    expect(verdictForSubscription([NAV21_COUPON_ID], "HK", "year")).toMatchObject({
      change: "interval_switch",
      target: ["NAV70"],
    });
  });

  it("an annual coupon on a quarterly subscription → replace with the pair", () => {
    expect(verdictForSubscription(["NAV100"], "ALL_MARKETS", "quarter")).toMatchObject({
      kind: "update",
      change: "interval_switch",
      target: PAIR,
    });
  });

  it("annual tier change → swap NAV70 ↔ NAV100", () => {
    expect(verdictForSubscription(["NAV70"], "ALL_MARKETS", "year")).toMatchObject({
      kind: "update",
      change: "swap",
      from: ["NAV70"],
      to: ["NAV100"],
    });
    expect(verdictForSubscription(["NAV100"], "ALL_MARKETS", "year")).toEqual({
      kind: "correct",
      couponIds: ["NAV100"],
    });
  });

  it("never touches SK50 — the personal forever deal", () => {
    expect(verdictForSubscription([SK50], "US")).toEqual({ kind: "unmanaged", couponId: SK50 });
  });

  it("refuses when an unmanaged, non-stackable coupon sits beside the Pepperstone one", () => {
    expect(verdictForSubscription([NAV30_COUPON_ID, SK50], "US").kind).toBe("unmanaged");
    expect(verdictForSubscription([NAV21_COUPON_ID, FAMILY], "HK").kind).toBe("unmanaged");
  });

  it("refuses to act on an unrecognised plan instead of touching the coupon", () => {
    expect(verdictForSubscription([NAV30_COUPON_ID], "HK ")).toEqual({
      kind: "unknown_plan",
      planType: "HK ",
    });
  });
});

describe("isManagedCoupon / isStackableExtra", () => {
  it("recognises only the four Pepperstone coupons as managed", () => {
    expect(isManagedCoupon(NAV21_COUPON_ID)).toBe(true);
    expect(isManagedCoupon(NAV30_COUPON_ID)).toBe(true);
    expect(isManagedCoupon("NAV70")).toBe(true);
    expect(isManagedCoupon("NAV100")).toBe(true);
    expect(isManagedCoupon(SK50)).toBe(false);
    expect(isManagedCoupon(EARLY10_COUPON_ID)).toBe(false);
    expect(isManagedCoupon(null)).toBe(false);
    expect(isManagedCoupon(undefined)).toBe(false);
  });

  it("EARLY10 is the only stackable extra", () => {
    expect(isStackableExtra(EARLY10_COUPON_ID)).toBe(true);
    expect(isStackableExtra(SK50)).toBe(false);
    expect(isStackableExtra(FAMILY)).toBe(false);
  });
});

describe("buildPhaseCouponPlan", () => {
  const phase = (
    planType: string | null,
    couponIds: string[] = [],
    isTrial = false
  ): PhaseCouponState => ({ planType, couponIds, isTrial });

  it("a pre-pair schedule (NAV30 in both phases) gets the full pair in every phase", () => {
    const plan = buildPhaseCouponPlan(
      [phase("ALL_MARKETS", [NAV30_COUPON_ID]), phase("US", [NAV30_COUPON_ID])],
      [NAV30_COUPON_ID]
    );
    expect(plan.phaseCouponIds).toEqual([PAIR, PAIR]);
    expect(plan.changed).toBe(true);
    expect(plan.blockers).toEqual([]);
  });

  it("the pair already in every phase → no change, but every phase still carries its list", () => {
    const plan = buildPhaseCouponPlan(
      [phase("ALL_MARKETS", PAIR), phase("US", PAIR)],
      PAIR
    );
    expect(plan.phaseCouponIds).toEqual([PAIR, PAIR]);
    expect(plan.changed).toBe(false);
  });

  it("resends EARLY10 after the pair on every phase that had it", () => {
    const plan = buildPhaseCouponPlan(
      [phase("ALL_MARKETS", [NAV30_COUPON_ID, EARLY10_COUPON_ID]), phase("US", [NAV30_COUPON_ID])],
      [NAV30_COUPON_ID, EARLY10_COUPON_ID]
    );
    expect(plan.phaseCouponIds).toEqual([[...PAIR, EARLY10_COUPON_ID], PAIR]);
    expect(plan.blockers).toEqual([]);
  });

  it("restores the pair on a phase a previous write emptied", () => {
    const plan = buildPhaseCouponPlan(
      [phase("ALL_MARKETS", PAIR), phase("US_HK", [])],
      PAIR
    );
    expect(plan.phaseCouponIds[1]).toEqual(PAIR);
    expect(plan.changed).toBe(true);
    expect(plan.notes.join(" ")).toContain("restored");
  });

  it("keeps whatever a phase has when there is no Pepperstone discount anywhere", () => {
    const plan = buildPhaseCouponPlan([phase("ALL_MARKETS"), phase("US")], []);
    expect(plan.phaseCouponIds).toEqual([[], []]);
    expect(plan.changed).toBe(false);
  });

  it("keeps an unmanaged coupon verbatim and blocks", () => {
    const plan = buildPhaseCouponPlan([phase("ALL_MARKETS", [SK50]), phase("US", [SK50])], [SK50]);
    expect(plan.phaseCouponIds).toEqual([[SK50], [SK50]]);
    expect(plan.changed).toBe(false);
    expect(plan.blockers).toHaveLength(2);
  });

  it("leaves an unparseable phase plan untouched and blocks", () => {
    const plan = buildPhaseCouponPlan(
      [phase("ALL_MARKETS", PAIR), phase("HK ", [NAV30_COUPON_ID])],
      PAIR
    );
    expect(plan.phaseCouponIds[1]).toEqual([NAV30_COUPON_ID]);
    expect(plan.blockers.join(" ")).toContain("unknown plan");
  });

  it("carries a trial phase's coupons verbatim", () => {
    const plan = buildPhaseCouponPlan(
      [phase("ALL_MARKETS", [NAV21_COUPON_ID], true), phase("US", PAIR)],
      PAIR
    );
    expect(plan.phaseCouponIds[0]).toEqual([NAV21_COUPON_ID]);
    expect(plan.phaseCouponIds[1]).toEqual(PAIR);
    expect(plan.changed).toBe(false);
  });

  it("annual phases use the single annual coupon per tier", () => {
    const plan = buildPhaseCouponPlan(
      [
        { planType: "ALL_MARKETS", couponIds: ["NAV100"], interval: "year" },
        { planType: "US", couponIds: ["NAV100"], interval: "year" },
      ],
      ["NAV100"]
    );
    expect(plan.phaseCouponIds).toEqual([["NAV100"], ["NAV70"]]);
    expect(plan.changed).toBe(true);
  });

  it("annual → quarterly phase gets the pair", () => {
    const plan = buildPhaseCouponPlan(
      [
        { planType: "ALL_MARKETS", couponIds: ["NAV100"], interval: "year" },
        { planType: "ALL_MARKETS", couponIds: ["NAV100"], interval: "quarter" },
      ],
      ["NAV100"]
    );
    expect(plan.phaseCouponIds).toEqual([["NAV100"], PAIR]);
  });
});
