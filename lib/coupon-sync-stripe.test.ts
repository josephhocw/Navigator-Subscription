import { describe, test, expect } from "vitest";
import type Stripe from "stripe";
import { StripeCouponManager } from "./coupon-sync-stripe.js";
import type { ShortfallOutcome, ShortfallRefunder, ShortfallRefundRequest } from "./coupon-shortfall-stripe.js";
import { NAV21_COUPON_ID, NAV30_COUPON_ID } from "./coupon-sync.js";

const ALL_MARKETS_PRICE = "price_1Te9XoPApeZiCPK2HqYrNNK1";
const EVENT_CREATED = new Date(1795394148 * 1000);

/** A subscription that just upgraded HK → All Markets and still carries NAV21. */
function fakeStripe(startCoupon: string = NAV21_COUPON_ID) {
  let coupon = startCoupon;
  const updates: unknown[] = [];
  const sdk = {
    subscriptions: {
      retrieve: async (id: string) => ({
        id,
        status: "active",
        schedule: null,
        discounts: [{ coupon: { id: coupon } }],
        items: { data: [{ price: { id: ALL_MARKETS_PRICE, unit_amount: 41700 } }] },
      }),
      update: async (_id: string, params: { discounts: Array<{ coupon: string }> }) => {
        updates.push(params);
        coupon = params.discounts[0].coupon;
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

describe("StripeCouponManager + shortfall refund", () => {
  test("after a live swap on an immediate plan change, the refunder runs with the swap facts", async () => {
    const { sdk } = fakeStripe();
    const refunder = new RecordingRefunder(refunded);
    const result = await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS", {
      refundShortfall: { eventCreated: EVENT_CREATED },
    });

    expect(result.applied).toBe(true);
    expect(refunder.calls).toEqual([
      {
        subscriptionId: "sub_1",
        fromCouponId: NAV21_COUPON_ID,
        toCouponId: NAV30_COUPON_ID,
        newPriceId: ALL_MARKETS_PRICE,
        newPriceUnitAmount: 41700,
        eventCreated: EVENT_CREATED,
      },
    ]);
    expect(result.shortfall).toEqual(refunded);
  });

  test("no shortfall option (downgrade / undo / annual paths) → refunder never runs", async () => {
    const { sdk } = fakeStripe();
    const refunder = new RecordingRefunder(refunded);
    const result = await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS");
    expect(result.applied).toBe(true);
    expect(refunder.calls).toHaveLength(0);
    expect(result.shortfall).toBeUndefined();
  });

  test("coupon sync in dry-run swaps nothing, so no refund either", async () => {
    const { sdk, updates } = fakeStripe();
    const refunder = new RecordingRefunder(refunded);
    await new StripeCouponManager(sdk, true, refunder).sync("sub_1", "ALL_MARKETS", {
      refundShortfall: { eventCreated: EVENT_CREATED },
    });
    expect(updates).toHaveLength(0);
    expect(refunder.calls).toHaveLength(0);
  });

  test("coupon already correct (no swap) → no refund", async () => {
    const { sdk } = fakeStripe(NAV30_COUPON_ID);
    const refunder = new RecordingRefunder(refunded);
    const result = await new StripeCouponManager(sdk, false, refunder).sync("sub_1", "ALL_MARKETS", {
      refundShortfall: { eventCreated: EVENT_CREATED },
    });
    expect(result.applied).toBe(false);
    expect(refunder.calls).toHaveLength(0);
  });

  test("a refunder that throws is caught and reported as failed, never thrown", async () => {
    const { sdk } = fakeStripe();
    const result = await new StripeCouponManager(sdk, false, new RecordingRefunder("throw")).sync(
      "sub_1",
      "ALL_MARKETS",
      { refundShortfall: { eventCreated: EVENT_CREATED } }
    );
    expect(result.applied).toBe(true);
    expect(result.shortfall).toMatchObject({ kind: "failed", error: "boom" });
  });
});
