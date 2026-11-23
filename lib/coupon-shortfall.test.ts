import { describe, test, expect } from "vitest";
import {
  COUPON_SHORTFALL_REASON,
  couponShortfallCents,
  decideCouponShortfallRefund,
  pickPlanChangeInvoice,
  type InvoiceFacts,
  type ShortfallDecisionInput,
} from "./coupon-shortfall.js";
import { NAV21_COUPON_ID, NAV30_COUPON_ID } from "./coupon-sync.js";

// The live case, 23 Nov 2026 (sub_1UcjnYPApeZiCPK2sHXmOlmQ): HK with NAV21 →
// All Markets in the portal. The proration invoice charged All Markets at list
// price (NAV21 doesn't apply to it), then the coupon sync swapped in NAV30
// 8 seconds later. Numbers copied from in_1UelETPApeZiCPK2ZtXJDX8e.
const ALL_MARKETS_PRICE = "price_1Te9XoPApeZiCPK2HqYrNNK1";
const HK_PRICE = "price_1Te9RrPApeZiCPK2A0gTaF7Y";
const EVENT_CREATED = 1795394148;

function yoonSiongInvoice(o: Partial<InvoiceFacts> = {}): InvoiceFacts {
  return {
    id: "in_1UelETPApeZiCPK2ZtXJDX8e",
    billingReason: "subscription_update",
    status: "paid",
    amountPaid: 26895,
    created: 1795394145,
    currency: "sgd",
    postPaymentCreditNotesAmount: 0,
    linesComplete: true,
    lines: [
      // Unused time on HK (with $21 off) — a credit, never counted.
      { amount: -14643, priceId: HK_PRICE, quantity: 1, proration: true, discountAmount: 0 },
      // Remaining time on All Markets — charged with NO discount.
      { amount: 41538, priceId: ALL_MARKETS_PRICE, quantity: 1, proration: true, discountAmount: 0 },
    ],
    ...o,
  };
}

function input(o: Partial<ShortfallDecisionInput> = {}): ShortfallDecisionInput {
  return {
    previousCouponIds: [NAV21_COUPON_ID],
    addedCouponId: NAV30_COUPON_ID,
    coupon: { amountOff: 3000, currency: "sgd" },
    newPriceId: ALL_MARKETS_PRICE,
    newPriceUnitAmount: 41700,
    invoice: yoonSiongInvoice(),
    creditNotes: [],
    ...o,
  };
}

describe("couponShortfallCents", () => {
  test("Yoon Siong: $30 × 415.38/417 = $29.88", () => {
    expect(
      couponShortfallCents(yoonSiongInvoice().lines, ALL_MARKETS_PRICE, 41700, 3000)
    ).toBe(2988);
  });

  test("ignores the negative unused-time line and lines on other prices", () => {
    const lines = [
      { amount: -14643, priceId: HK_PRICE, quantity: 1, proration: true, discountAmount: 0 },
      { amount: 5000, priceId: HK_PRICE, quantity: 1, proration: true, discountAmount: 0 },
    ];
    expect(couponShortfallCents(lines, ALL_MARKETS_PRICE, 41700, 3000)).toBe(0);
  });

  test("ignores non-proration lines on the new price", () => {
    const lines = [
      { amount: 41700, priceId: ALL_MARKETS_PRICE, quantity: 1, proration: false, discountAmount: 0 },
    ];
    expect(couponShortfallCents(lines, ALL_MARKETS_PRICE, 41700, 3000)).toBe(0);
  });

  test("a discount already applied on the line reduces the shortfall", () => {
    // Some of the new coupon's worth already landed on the line ($10 of $29.88).
    const lines = [
      { amount: 41538, priceId: ALL_MARKETS_PRICE, quantity: 1, proration: true, discountAmount: 1000 },
    ];
    expect(couponShortfallCents(lines, ALL_MARKETS_PRICE, 41700, 3000)).toBe(1988);
  });

  test("a line already discounted in full owes nothing (floored at 0)", () => {
    const lines = [
      { amount: 41538, priceId: ALL_MARKETS_PRICE, quantity: 1, proration: true, discountAmount: 3000 },
    ];
    expect(couponShortfallCents(lines, ALL_MARKETS_PRICE, 41700, 3000)).toBe(0);
  });

  test("never more than the coupon's own amount", () => {
    // A line bigger than one full period (should never happen) still caps at $30.
    const lines = [
      { amount: 90000, priceId: ALL_MARKETS_PRICE, quantity: 1, proration: true, discountAmount: 0 },
    ];
    expect(couponShortfallCents(lines, ALL_MARKETS_PRICE, 41700, 3000)).toBe(3000);
  });

  test("quantity scales the full-period price (linked seats)", () => {
    // Two seats: the line is two seats' worth, the coupon is still one $30 off.
    const lines = [
      { amount: 83076, priceId: ALL_MARKETS_PRICE, quantity: 2, proration: true, discountAmount: 0 },
    ];
    expect(couponShortfallCents(lines, ALL_MARKETS_PRICE, 41700, 3000)).toBe(2988);
  });
});

describe("pickPlanChangeInvoice", () => {
  test("finds the paid subscription_update invoice next to the event", () => {
    const pick = pickPlanChangeInvoice([yoonSiongInvoice()], EVENT_CREATED);
    expect(pick).toMatchObject({ kind: "found", invoice: { id: "in_1UelETPApeZiCPK2ZtXJDX8e" } });
  });

  test("ignores renewals, zero-amount and far-away invoices", () => {
    const pick = pickPlanChangeInvoice(
      [
        yoonSiongInvoice({ id: "in_cycle", billingReason: "subscription_cycle" }),
        yoonSiongInvoice({ id: "in_zero", amountPaid: 0 }),
        yoonSiongInvoice({ id: "in_old", created: EVENT_CREATED - 3600 }),
      ],
      EVENT_CREATED
    );
    expect(pick.kind).toBe("none");
  });

  test("an unpaid plan-change invoice is reported, not refunded", () => {
    const pick = pickPlanChangeInvoice([yoonSiongInvoice({ status: "open" })], EVENT_CREATED);
    expect(pick).toMatchObject({ kind: "unpaid", invoiceId: "in_1UelETPApeZiCPK2ZtXJDX8e" });
  });

  test("two candidates in the window is ambiguous — never guess", () => {
    const pick = pickPlanChangeInvoice(
      [yoonSiongInvoice({ id: "in_a" }), yoonSiongInvoice({ id: "in_b", created: EVENT_CREATED + 30 })],
      EVENT_CREATED
    );
    expect(pick).toMatchObject({ kind: "ambiguous", invoiceIds: ["in_a", "in_b"] });
  });
});

describe("decideCouponShortfallRefund", () => {
  test("Yoon Siong → refund 2988 cents on the plan-change invoice", () => {
    expect(decideCouponShortfallRefund(input())).toMatchObject({
      kind: "refund",
      invoiceId: "in_1UelETPApeZiCPK2ZtXJDX8e",
      amountCents: 2988,
    });
  });

  test("the applicable coupon was already attached (pair in place) → nothing owed", () => {
    const d = decideCouponShortfallRefund(
      input({ previousCouponIds: [NAV21_COUPON_ID, NAV30_COUPON_ID], addedCouponId: NAV30_COUPON_ID })
    );
    expect(d.kind).toBe("nothing_owed");
  });

  test("no Pepperstone coupon before → nothing owed (the sync never grants one)", () => {
    expect(decideCouponShortfallRefund(input({ previousCouponIds: [] })).kind).toBe("nothing_owed");
    expect(decideCouponShortfallRefund(input({ previousCouponIds: ["SK50"] })).kind).toBe("nothing_owed");
  });

  test("no coupon added, or an unmanaged one → nothing owed", () => {
    expect(decideCouponShortfallRefund(input({ addedCouponId: null })).kind).toBe("nothing_owed");
    expect(decideCouponShortfallRefund(input({ addedCouponId: "SK50" })).kind).toBe("nothing_owed");
  });

  test("partner added on a pre-pair subscriber whose upgrade really was charged short → refund", () => {
    // NAV21 alone, HK → All Markets: the sync ADDS NAV30 (no swap), and the
    // invoice line has no discount — the shortfall is real.
    expect(decideCouponShortfallRefund(input())).toMatchObject({ kind: "refund", amountCents: 2988 });
  });

  test("line already discounted in full → nothing owed", () => {
    const inv = yoonSiongInvoice();
    inv.lines[1] = { ...inv.lines[1], discountAmount: 2988 };
    expect(decideCouponShortfallRefund(input({ invoice: inv })).kind).toBe("nothing_owed");
  });

  test("already-discounted line → reduced refund", () => {
    const inv = yoonSiongInvoice();
    inv.lines[1] = { ...inv.lines[1], discountAmount: 2000 };
    expect(decideCouponShortfallRefund(input({ invoice: inv }))).toMatchObject({
      kind: "refund",
      amountCents: 988,
    });
  });

  test("our own credit note already on the invoice → already refunded (duplicate delivery)", () => {
    const d = decideCouponShortfallRefund(
      input({ creditNotes: [{ id: "cn_1", reason: COUPON_SHORTFALL_REASON }] })
    );
    expect(d).toMatchObject({ kind: "already_refunded", creditNoteId: "cn_1" });
  });

  test("someone else's credit note on the invoice → refuse (Joseph may have refunded by hand)", () => {
    const d = decideCouponShortfallRefund(input({ creditNotes: [{ id: "cn_manual", reason: null }] }));
    expect(d.kind).toBe("refuse");
  });

  test("post-payment credit already on the invoice → refuse", () => {
    const d = decideCouponShortfallRefund(
      input({ invoice: yoonSiongInvoice({ postPaymentCreditNotesAmount: 2988 }) })
    );
    expect(d.kind).toBe("refuse");
  });

  test("a percent-off coupon or a currency mismatch → refuse", () => {
    expect(decideCouponShortfallRefund(input({ coupon: { amountOff: null, currency: null } })).kind).toBe(
      "refuse"
    );
    expect(decideCouponShortfallRefund(input({ coupon: { amountOff: 3000, currency: "usd" } })).kind).toBe(
      "refuse"
    );
  });

  test("missing new-price amount or truncated invoice lines → refuse", () => {
    expect(decideCouponShortfallRefund(input({ newPriceUnitAmount: null })).kind).toBe("refuse");
    expect(
      decideCouponShortfallRefund(input({ invoice: yoonSiongInvoice({ linesComplete: false }) })).kind
    ).toBe("refuse");
  });

  test("a shortfall bigger than what was paid → refuse", () => {
    const d = decideCouponShortfallRefund(input({ invoice: yoonSiongInvoice({ amountPaid: 1000 }) }));
    expect(d.kind).toBe("refuse");
  });
});
