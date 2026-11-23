import { describe, test, expect } from "vitest";
import type Stripe from "stripe";
import { StripeCouponManager, subscriptionDiscountParams } from "./coupon-sync-stripe.js";
import type { ShortfallOutcome, ShortfallRefunder, ShortfallRefundRequest } from "./coupon-shortfall-stripe.js";
import { EARLY10_COUPON_ID, NAV21_COUPON_ID, NAV30_COUPON_ID } from "./coupon-sync.js";

const ALL_MARKETS_PRICE = "price_1Te9XoPApeZiCPK2HqYrNNK1";
const HK_PRICE = "price_1Te9RrPApeZiCPK2A0gTaF7Y";
const EVENT_CREATED = new Date(1795394148 * 1000);
const PAIR = [NAV21_COUPON_ID, NAV30_COUPON_ID];

type Disc = { id: string; coupon: { id: string } };
const disc = (coupon: string, id = `di_${coupon}`): Disc => ({ id, coupon: { id: coupon } });

/**
 * A subscription with the given discounts. `update` applies the requested
 * discount list the way Stripe would: a {discount} ref keeps that discount, a
 * {coupon} creates a new one.
 */
function fakeStripe(start: Disc[], priceId = ALL_MARKETS_PRICE, unitAmount = 41700) {
  let discounts = [...start];
  const updates: Array<{ discounts: Array<{ coupon?: string; discount?: string }> }> = [];
  const sdk = {
    subscriptions: {
      retrieve: async (id: string) => ({
        id,
        status: "active",
        schedule: null,
        discounts,
        items: { data: [{ price: { id: priceId, unit_amount: unitAmount } }] },
      }),
      update: async (_id: string, params: { discounts: Array<{ coupon?: string; discount?: string }> }) => {
        updates.push(params);
        discounts = params.discounts.map((d, i) =>
          d.discount ? discounts.find((x) => x.id === d.discount)! : disc(d.coupon!, `di_new_${i}`)
        );
        return {};
      },
    },
  } as unknown as Stripe;
  return { sdk, updates };
}

class RecordingRefunder implements ShortfallRefunder {
  calls: ShortfallRefundRequest[] = [];
  constructor(private readonly outcome: ShortfallOutcome | "throw") {}
  async refund(req: ShortfallRefundRequest): Promise<ShortfallOutcome> {
    this.calls.push(req);
    if (this.outcome === "throw") throw new Error("boom");
    return this.outcome;
  }
}

const refunded: ShortfallOutcome = {
  kind: "refunded",
  invoiceId: "in_1",
  amountCents: 2988,
  creditNoteId: "cn_1",
  detail: "x",
};
const withRefund = { refundShortfall: { eventCreated: EVENT_CREATED } };

describe("subscriptionDiscountParams", () => {
  test("reuses existing discounts by id and adds new coupons — keeps a once-coupon's state and promo codes", () => {
    const existing = [disc(NAV30_COUPON_ID), disc(EARLY10_COUPON_ID)] as unknown as Stripe.Discount[];
    expect(subscriptionDiscountParams(existing, [...PAIR, EARLY10_COUPON_ID])).toEqual([
      { coupon: NAV21_COUPON_ID },
      { discount: "di_7imb0DBR" },
      { discount: "di_EARLY10" },
    ]);
  });
});

describe("StripeCouponManager — the quarterly pair", () => {
  test("pair already attached → no write", async () => {
    const { sdk, updates } = fakeStripe(PAIR.map((c) => disc(c)));
    const result = await new StripeCouponManager(sdk, false).sync("sub_1", "ALL_MARKETS");
    expect(result.applied).toBe(false);
    expect(result.summary).toMatch(/already correct/);
    expect(updates).toHaveLength(0);
  });

  test("NAV21 alone → adds NAV30, keeping the existing NAV21 discount and EARLY10 last", async () => {
    const { sdk, updates } = fakeStripe([disc(EARLY10_COUPON_ID), disc(NAV21_COUPON_ID)], HK_PRICE, 16800);
    const result = await new StripeCouponManager(sdk, false).sync("sub_1", "HK");
    expect(result.applied).toBe(true);
    expect(result.destroyed).toBe(false);
    expect(result.blockers).toEqual([]);
    expect(updates[0].discounts).toEqual([
      { discount: "di_gcUCHGHv" },
      { coupon: NAV30_COUPON_ID },
      { discount: "di_EARLY10" },
    ]);
  });

  test("dry run reports the add and writes nothing", async () => {
    const { sdk, updates } = fakeStripe([disc(NAV21_COUPON_ID)], HK_PRICE, 16800);
    const result = await new StripeCouponManager(sdk, true).sync("sub_1", "HK");
    expect(result.summary).toMatch(/^dry run — would/);
    expect(updates).toHaveLength(0);
  });
});

describe("StripeCouponManager + shortfall refund", () => {
  test("pre-pair NAV21 sub upgraded to All Markets: NAV30 added, refunder asked about NAV30", async () => {
    const { sdk } = fakeStripe([disc(NAV21_COUPON_ID)]);
    const refunder = new RecordingRefunder(refunded);
    const result = await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS", withRefund);

    expect(result.applied).toBe(true);
    expect(refunder.calls).toEqual([
      {
        subscriptionId: "sub_1",
        previousCouponIds: [NAV21_COUPON_ID],
        addedCouponId: NAV30_COUPON_ID,
        newPriceId: ALL_MARKETS_PRICE,
        newPriceUnitAmount: 41700,
        eventCreated: EVENT_CREATED,
      },
    ]);
    expect(result.shortfall).toEqual(refunded);
  });

  test("partner added but the coupon that applies was ALREADY on → no refund asked", async () => {
    // NAV21 alone on HK: the sync adds NAV30, which doesn't apply to HK.
    const { sdk } = fakeStripe([disc(NAV21_COUPON_ID)], HK_PRICE, 16800);
    const refunder = new RecordingRefunder(refunded);
    const result = await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "HK", withRefund);
    expect(result.applied).toBe(true);
    expect(refunder.calls).toHaveLength(0);
    expect(result.shortfall).toBeUndefined();
  });

  test("pair already on (the normal case after migration) → no write, no refund", async () => {
    const { sdk } = fakeStripe(PAIR.map((c) => disc(c)));
    const refunder = new RecordingRefunder(refunded);
    await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS", withRefund);
    expect(refunder.calls).toHaveLength(0);
  });

  test("no shortfall option (downgrade / undo / annual paths) → refunder never runs", async () => {
    const { sdk } = fakeStripe([disc(NAV21_COUPON_ID)]);
    const refunder = new RecordingRefunder(refunded);
    const result = await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS");
    expect(result.applied).toBe(true);
    expect(refunder.calls).toHaveLength(0);
  });

  test("coupon sync in dry-run writes nothing, so no refund either", async () => {
    const { sdk, updates } = fakeStripe([disc(NAV21_COUPON_ID)]);
    const refunder = new RecordingRefunder(refunded);
    await new StripeCouponManager(sdk, true, refunder).sync("sub_1", "ALL_MARKETS", withRefund);
    expect(updates).toHaveLength(0);
    expect(refunder.calls).toHaveLength(0);
  });

  test("no Pepperstone coupon → nothing written, no refund (never grants)", async () => {
    const { sdk, updates } = fakeStripe([]);
    const refunder = new RecordingRefunder(refunded);
    await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS", withRefund);
    expect(updates).toHaveLength(0);
    expect(refunder.calls).toHaveLength(0);
  });

  test("a refunder that throws is caught and reported as failed, never thrown", async () => {
    const { sdk } = fakeStripe([disc(NAV21_COUPON_ID)]);
    const result = await new StripeCouponManager(sdk, false, new RecordingRefunder("throw")).sync(
      "sub_1",
      "ALL_MARKETS",
      withRefund
    );
    expect(result.applied).toBe(true);
    expect(result.shortfall).toMatchObject({ kind: "failed", error: "boom" });
  });
});

describe("StripeCouponManager — schedule phases", () => {
  // The live portal shape (row 293, 2026-11-22): a phase discount can be a
  // reference `{ discount: "di_…", coupon: null }` to the subscription's own
  // discount. It must be resolved, kept, and resent as that same reference.
  function scheduleStripe() {
    const scheduleUpdates: Array<{ phases: Array<{ discounts: unknown[]; trial?: boolean }> }> = [];
    const sdk = {
      subscriptions: {
        retrieve: async (id: string) => ({
          id,
          status: "trialing",
          schedule: "sub_sched_1",
          discounts: [disc(NAV30_COUPON_ID, "di_sub_nav30")],
          items: { data: [{ price: { id: ALL_MARKETS_PRICE, unit_amount: 41700 } }] },
        }),
      },
      subscriptionSchedules: {
        retrieve: async () => ({
          id: "sub_sched_1",
          phases: [
            {
              start_date: 1,
              end_date: 2,
              proration_behavior: "none",
              items: [{ price: ALL_MARKETS_PRICE, quantity: 1 }],
              discounts: [{ coupon: null, discount: "di_sub_nav30", promotion_code: null }],
            },
            {
              start_date: 2,
              end_date: 3,
              proration_behavior: "none",
              items: [{ price: HK_PRICE, quantity: 1 }],
              discounts: [{ coupon: NAV30_COUPON_ID, discount: null, promotion_code: null }],
            },
          ],
        }),
        update: async (_id: string, params: { phases: Array<{ discounts: unknown[]; trial?: boolean }> }) => {
          scheduleUpdates.push(params);
          return {};
        },
      },
    } as unknown as Stripe;
    return { sdk, scheduleUpdates };
  }

  test("every phase gets the full pair; a discount ref is resent as the same ref; trial forced on phase 0", async () => {
    const { sdk, scheduleUpdates } = scheduleStripe();
    const result = await new StripeCouponManager(sdk, false).sync("sub_1", "HK");
    expect(result.route).toBe("schedule");
    expect(scheduleUpdates).toHaveLength(1);
    const [p0, p1] = scheduleUpdates[0].phases;
    // Trial phase: carried verbatim (its NAV30 ref), trial forced.
    expect(p0.discounts).toEqual([{ discount: "di_sub_nav30" }]);
    expect(p0.trial).toBe(true);
    // Charging phase: the pair, keeping the existing NAV30 entry as written.
    expect(p1.discounts).toEqual([{ coupon: NAV21_COUPON_ID }, { coupon: NAV30_COUPON_ID }]);
  });
});
