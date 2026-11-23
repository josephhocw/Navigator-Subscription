import { describe, test, expect } from "vitest";
import type Stripe from "stripe";
import {
  StripeShortfallRefunder,
  couponShortfallRefundIsDryRun,
  type ShortfallRefundRequest,
} from "./coupon-shortfall-stripe.js";
import { COUPON_SHORTFALL_REASON } from "./coupon-shortfall.js";
import { NAV21_COUPON_ID, NAV30_COUPON_ID } from "./coupon-sync.js";

const ALL_MARKETS_PRICE = "price_1Te9XoPApeZiCPK2HqYrNNK1";
const HK_PRICE = "price_1Te9RrPApeZiCPK2A0gTaF7Y";
const INVOICE_ID = "in_1UelETPApeZiCPK2ZtXJDX8e";

// The live invoice, in the basil API shape the webhook's client speaks.
function liveInvoice(o: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    billing_reason: "subscription_update",
    status: "paid",
    amount_paid: 26895,
    created: 1795394145,
    currency: "sgd",
    post_payment_credit_notes_amount: 0,
    lines: {
      has_more: false,
      data: [
        {
          amount: -14643,
          quantity: 1,
          discount_amounts: [{ amount: 0, discount: "di_old" }],
          pricing: { price_details: { price: HK_PRICE } },
          parent: { subscription_item_details: { proration: true } },
        },
        {
          amount: 41538,
          quantity: 1,
          discount_amounts: [{ amount: 0, discount: "di_old" }],
          pricing: { price_details: { price: ALL_MARKETS_PRICE } },
          parent: { subscription_item_details: { proration: true } },
        },
      ],
    },
    ...o,
  };
}

interface FakeOpts {
  invoices?: unknown[];
  creditNotes?: unknown[];
  createThrows?: boolean;
}

function fakeStripe(opts: FakeOpts = {}) {
  const calls = {
    invoiceList: [] as unknown[],
    creditNoteList: [] as unknown[],
    create: [] as Array<{ params: Stripe.CreditNoteCreateParams; options: unknown }>,
  };
  const creditNotes = [...(opts.creditNotes ?? [])];
  const sdk = {
    invoices: {
      list: async (params: unknown) => {
        calls.invoiceList.push(params);
        return { data: opts.invoices ?? [liveInvoice()], has_more: false };
      },
    },
    coupons: {
      retrieve: async (id: string) => ({ id, amount_off: id === NAV30_COUPON_ID ? 3000 : 2100, currency: "sgd" }),
    },
    creditNotes: {
      list: async (params: unknown) => {
        calls.creditNoteList.push(params);
        return { data: creditNotes, has_more: false };
      },
      create: async (params: Stripe.CreditNoteCreateParams, options: unknown) => {
        calls.create.push({ params, options });
        if (opts.createThrows) throw new Error("card_declined: refund failed");
        const note = { id: `cn_${calls.create.length}`, metadata: params.metadata, status: "issued" };
        creditNotes.push(note);
        return note;
      },
    },
  } as unknown as Stripe;
  return { sdk, calls };
}

const request: ShortfallRefundRequest = {
  subscriptionId: "sub_1UcjnYPApeZiCPK2sHXmOlmQ",
  previousCouponIds: [NAV21_COUPON_ID],
  addedCouponId: NAV30_COUPON_ID,
  newPriceId: ALL_MARKETS_PRICE,
  newPriceUnitAmount: 41700,
  eventCreated: new Date(1795394148 * 1000),
};

describe("couponShortfallRefundIsDryRun", () => {
  test("only the literal false goes live", () => {
    expect(couponShortfallRefundIsDryRun({})).toBe(true);
    expect(couponShortfallRefundIsDryRun({ COUPON_SHORTFALL_REFUND_DRY_RUN: "" })).toBe(true);
    expect(couponShortfallRefundIsDryRun({ COUPON_SHORTFALL_REFUND_DRY_RUN: "flase" })).toBe(true);
    expect(couponShortfallRefundIsDryRun({ COUPON_SHORTFALL_REFUND_DRY_RUN: " False " })).toBe(false);
  });
});

describe("StripeShortfallRefunder", () => {
  test("live: issues one credit note refunding 2988 to the card, tagged for idempotency", async () => {
    const { sdk, calls } = fakeStripe();
    const out = await new StripeShortfallRefunder(sdk, false).refund(request);

    expect(out).toMatchObject({ kind: "refunded", invoiceId: INVOICE_ID, amountCents: 2988, creditNoteId: "cn_1" });
    expect(calls.create).toHaveLength(1);
    const { params, options } = calls.create[0];
    expect(params.invoice).toBe(INVOICE_ID);
    expect(params.refund_amount).toBe(2988);
    expect(params.lines).toEqual([
      expect.objectContaining({ type: "custom_line_item", quantity: 1, unit_amount: 2988 }),
    ]);
    expect(params.metadata).toMatchObject({ reason: COUPON_SHORTFALL_REASON });
    expect(params.memo).toBeTruthy();
    expect(options).toEqual({ idempotencyKey: `coupon-shortfall:${INVOICE_ID}` });
    // The invoice search is anchored to the event, not to "now".
    expect(calls.invoiceList[0]).toMatchObject({ subscription: request.subscriptionId });
  });

  test("dry run: computes and reports the amount, writes nothing", async () => {
    const { sdk, calls } = fakeStripe();
    const out = await new StripeShortfallRefunder(sdk, true).refund(request);
    expect(out).toMatchObject({ kind: "dry_run", invoiceId: INVOICE_ID, amountCents: 2988 });
    expect(calls.create).toHaveLength(0);
  });

  test("duplicate delivery: a second run finds its own credit note and issues no second one", async () => {
    const { sdk, calls } = fakeStripe();
    const refunder = new StripeShortfallRefunder(sdk, false);
    await refunder.refund(request);
    const second = await refunder.refund(request);
    expect(second).toMatchObject({ kind: "already_refunded", invoiceId: INVOICE_ID, creditNoteId: "cn_1" });
    expect(calls.create).toHaveLength(1);
  });

  test("an existing credit note from our metadata blocks the refund", async () => {
    const { sdk, calls } = fakeStripe({
      creditNotes: [{ id: "cn_prev", metadata: { reason: COUPON_SHORTFALL_REASON }, status: "issued" }],
    });
    const out = await new StripeShortfallRefunder(sdk, false).refund(request);
    expect(out.kind).toBe("already_refunded");
    expect(calls.create).toHaveLength(0);
  });

  test("no matching invoice → none, nothing written", async () => {
    const { sdk, calls } = fakeStripe({ invoices: [liveInvoice({ billing_reason: "subscription_cycle" })] });
    const out = await new StripeShortfallRefunder(sdk, false).refund(request);
    expect(out.kind).toBe("none");
    expect(calls.create).toHaveLength(0);
  });

  test("an unpaid plan-change invoice → needs a human, nothing written", async () => {
    const { sdk, calls } = fakeStripe({ invoices: [liveInvoice({ status: "open", amount_paid: 0 })] });
    const out = await new StripeShortfallRefunder(sdk, false).refund(request);
    expect(out.kind).toBe("needs_human");
    expect(calls.create).toHaveLength(0);
  });

  test("a Stripe error never throws — it comes back as failed, with the amount for the manual fix", async () => {
    const { sdk } = fakeStripe({ createThrows: true });
    const out = await new StripeShortfallRefunder(sdk, false).refund(request);
    expect(out).toMatchObject({ kind: "failed", invoiceId: INVOICE_ID, amountCents: 2988 });
    if (out.kind === "failed") expect(out.error).toMatch(/refund failed/);
  });
});
