// =============================================================================
// Coupon shortfall — the decision maths. Pure: no Stripe, no I/O.
//
// Why this exists (live case 2026-11-23, sub_1UcjnYPApeZiCPK2sHXmOlmQ):
// a Pepperstone subscriber on a single market (NAV21, $21 off — applies to
// single-market products only) upgraded to All Markets in the customer portal.
// Upgrades are immediate and invoice on the spot, so the proration invoice
// charged "remaining time on All Markets" with NO discount — NAV21 doesn't
// apply to All Markets, and NAV30 wasn't attached yet. The coupon sync swapped
// NAV21 → NAV30 eight seconds later, but by then the money had moved: the
// upgrade was billed at list price, $30 × 415.38/417 = $29.88 too much.
//
// Prevention isn't possible from the webhook: the portal creates, finalises and
// charges the invoice in the same request that changes the plan (created,
// finalized_at and paid_at are the same second), before any event reaches us.
// So the fix is to make the subscriber whole afterwards — a credit note on that
// invoice refunding the shortfall to the card. This file decides how much, and
// whether at all; `coupon-shortfall-stripe.ts` does the Stripe calls.
//
// Amounts are in cents (Stripe's smallest unit) throughout.
// =============================================================================

import { isManagedCoupon, couponCodeFor } from "./coupon-sync.js";

/** `metadata.reason` on every credit note this feature issues — the idempotency tag. */
export const COUPON_SHORTFALL_REASON = "coupon_tier_shortfall";

/**
 * How far from the plan-change event the invoice may be. The live invoice was
 * created 3 seconds before its event; ten minutes is generous for Stripe's own
 * lag without reaching a different plan change.
 */
export const PLAN_CHANGE_INVOICE_WINDOW_SECONDS = 600;

/** One invoice line, reduced to what the maths needs. */
export interface InvoiceLineFacts {
  /** Line amount in cents (negative for an unused-time credit). */
  amount: number;
  priceId: string | null;
  quantity: number;
  /** Is this a proration line raised by the plan change? */
  proration: boolean;
  /** Sum of the discount already applied to this line, in cents. */
  discountAmount: number;
}

/** One invoice, reduced to what the decision needs. */
export interface InvoiceFacts {
  id: string;
  billingReason: string | null;
  status: string | null;
  amountPaid: number;
  /** Unix seconds. */
  created: number;
  currency: string;
  /** Credit notes already issued against this invoice after it was paid, in cents. */
  postPaymentCreditNotesAmount: number;
  /** False when Stripe paginated the lines and we only hold some of them. */
  linesComplete: boolean;
  lines: InvoiceLineFacts[];
}

/** A credit note already on the invoice. `reason` is its `metadata.reason`. */
export interface CreditNoteFacts {
  id: string;
  reason: string | null;
}

// -----------------------------------------------------------------------------
// The shortfall itself
// -----------------------------------------------------------------------------

/**
 * How much of the NEW coupon the plan-change invoice failed to apply, in cents.
 *
 * For each positive proration line on the new price: the coupon's worth for the
 * fraction of a period that line covers (`amountOff × line / fullPeriodPrice`)
 * minus whatever discount already landed on the line. Summed, rounded to the
 * cent, floored at 0 (never claw back) and capped at one coupon's worth.
 *
 * The full-period price is `unitAmount × quantity`: a coupon's amount_off is
 * taken once per invoice, not once per seat.
 */
export function couponShortfallCents(
  lines: InvoiceLineFacts[],
  newPriceId: string,
  newPriceUnitAmount: number,
  couponAmountOff: number
): number {
  if (!(newPriceUnitAmount > 0) || !(couponAmountOff > 0)) return 0;
  let raw = 0;
  for (const line of lines) {
    if (!line.proration || line.amount <= 0 || line.priceId !== newPriceId) continue;
    const fullPeriod = newPriceUnitAmount * Math.max(1, line.quantity || 1);
    raw += couponAmountOff * (line.amount / fullPeriod) - line.discountAmount;
  }
  const cents = Math.round(raw);
  return Math.min(couponAmountOff, Math.max(0, cents));
}

// -----------------------------------------------------------------------------
// Which invoice was the plan change?
// -----------------------------------------------------------------------------

export type InvoicePick =
  | { kind: "found"; invoice: InvoiceFacts }
  /** The plan change raised an invoice that hasn't been paid (e.g. 3-D Secure pending). */
  | { kind: "unpaid"; invoiceId: string; status: string | null }
  | { kind: "ambiguous"; invoiceIds: string[] }
  | { kind: "none"; reason: string };

/**
 * Pick the invoice the plan change raised: billing_reason `subscription_update`,
 * paid, money actually collected, created within the window of the event.
 * Conservative by design — two candidates is ambiguous and goes to a human.
 */
export function pickPlanChangeInvoice(
  invoices: InvoiceFacts[],
  eventCreatedSeconds: number,
  windowSeconds: number = PLAN_CHANGE_INVOICE_WINDOW_SECONDS
): InvoicePick {
  const near = invoices.filter(
    (i) =>
      i.billingReason === "subscription_update" &&
      Math.abs(i.created - eventCreatedSeconds) <= windowSeconds
  );
  const paid = near.filter((i) => i.status === "paid" && i.amountPaid > 0);

  if (paid.length > 1) {
    return { kind: "ambiguous", invoiceIds: paid.map((i) => i.id) };
  }
  if (paid.length === 1) return { kind: "found", invoice: paid[0] };

  const unpaid = near.find((i) => i.status === "open" || i.status === "draft");
  if (unpaid) return { kind: "unpaid", invoiceId: unpaid.id, status: unpaid.status };

  return { kind: "none", reason: "no paid plan-change invoice near the event" };
}

// -----------------------------------------------------------------------------
// The decision
// -----------------------------------------------------------------------------

export interface ShortfallDecisionInput {
  /** Coupons the subscription carried BEFORE the sync's write. */
  previousCouponIds: string[];
  /**
   * The managed coupon that applies to the new plan, when the write had to
   * ADD it (a swap, an interval switch, or adding the missing partner of the
   * quarterly pair). Null = nothing applicable was added.
   */
  addedCouponId: string | null;
  /** The new coupon's terms, from Stripe. */
  coupon: { amountOff: number | null; currency: string | null };
  newPriceId: string;
  /** Full-period price of the new plan, in cents. */
  newPriceUnitAmount: number | null;
  invoice: InvoiceFacts;
  creditNotes: CreditNoteFacts[];
}

export type ShortfallDecision =
  | { kind: "refund"; invoiceId: string; amountCents: number; detail: string }
  /** Quiet outcome: nothing is owed. */
  | { kind: "nothing_owed"; invoiceId: string; reason: string }
  /** Our credit note is already there — a redelivered event. Quiet. */
  | { kind: "already_refunded"; invoiceId: string; creditNoteId: string }
  /** Something we won't act on automatically — needs Joseph. */
  | { kind: "refuse"; invoiceId: string; reason: string; amountCents?: number };

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * Should the subscriber get money back for the plan-change invoice, and how much?
 *
 * Only when the sync had to ADD the managed coupon that applies to the new
 * plan to a subscriber who already held a Pepperstone coupon (a swap, or the
 * missing half of the quarterly pair). If that coupon was already attached,
 * Stripe applied it on the invoice itself — nothing owed. No prior Pepperstone
 * coupon owes nothing: the sync never grants a discount, so neither does this.
 */
export function decideCouponShortfallRefund(input: ShortfallDecisionInput): ShortfallDecision {
  const { invoice, addedCouponId } = input;
  const invoiceId = invoice.id;
  const previousManaged = input.previousCouponIds.filter(isManagedCoupon);

  if (previousManaged.length === 0) {
    return { kind: "nothing_owed", invoiceId, reason: "no Pepperstone coupon before — the sync never grants one" };
  }
  if (!addedCouponId || !isManagedCoupon(addedCouponId)) {
    return { kind: "nothing_owed", invoiceId, reason: "no managed coupon was added" };
  }
  if (input.previousCouponIds.includes(addedCouponId)) {
    return { kind: "nothing_owed", invoiceId, reason: `${couponCodeFor(addedCouponId)} was already attached` };
  }
  const toCouponId = addedCouponId;

  // Idempotency first: Stripe redelivers events, and our tag means done.
  const ours = input.creditNotes.find((c) => c.reason === COUPON_SHORTFALL_REASON);
  if (ours) return { kind: "already_refunded", invoiceId, creditNoteId: ours.id };

  const { amountOff, currency } = input.coupon;
  if (!amountOff || amountOff <= 0) {
    return { kind: "refuse", invoiceId, reason: `${couponCodeFor(toCouponId)} is not a fixed-amount coupon` };
  }
  if (!currency || currency.toLowerCase() !== invoice.currency.toLowerCase()) {
    return {
      kind: "refuse",
      invoiceId,
      reason: `coupon currency ${currency ?? "?"} ≠ invoice currency ${invoice.currency}`,
    };
  }
  if (!input.newPriceUnitAmount || input.newPriceUnitAmount <= 0) {
    return { kind: "refuse", invoiceId, reason: "new plan price amount unknown" };
  }
  if (!invoice.linesComplete) {
    return { kind: "refuse", invoiceId, reason: "invoice has more lines than were read" };
  }

  const amountCents = couponShortfallCents(
    invoice.lines,
    input.newPriceId,
    input.newPriceUnitAmount,
    amountOff
  );
  const newLines = invoice.lines.filter(
    (l) => l.proration && l.amount > 0 && l.priceId === input.newPriceId
  );
  const charged = newLines.reduce((s, l) => s + l.amount, 0);
  const applied = newLines.reduce((s, l) => s + l.discountAmount, 0);
  const detail =
    `had ${previousManaged.map(couponCodeFor).join("+")}, added ${couponCodeFor(toCouponId)}: ` +
    `${dollars(amountOff)} × ${dollars(charged)}/${dollars(input.newPriceUnitAmount)}` +
    ` − ${dollars(applied)} already applied = ${dollars(amountCents)}`;

  if (amountCents <= 0) {
    return { kind: "nothing_owed", invoiceId, reason: `nothing owed (${detail})` };
  }

  // Any other credit note on the invoice (or post-payment credit) means a
  // human has already been in here — maybe refunding this very shortfall.
  if (input.creditNotes.length > 0 || invoice.postPaymentCreditNotesAmount > 0) {
    return {
      kind: "refuse",
      invoiceId,
      amountCents,
      reason: "the invoice already has a credit note — it may have been refunded by hand",
    };
  }
  if (amountCents > invoice.amountPaid) {
    return {
      kind: "refuse",
      invoiceId,
      amountCents,
      reason: `shortfall ${dollars(amountCents)} is more than the ${dollars(invoice.amountPaid)} paid`,
    };
  }

  return { kind: "refund", invoiceId, amountCents, detail };
}
