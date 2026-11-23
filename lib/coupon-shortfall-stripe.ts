// =============================================================================
// Coupon shortfall — the Stripe half.
//
// `coupon-shortfall.ts` decides; this file reads the invoice and credit notes,
// and (live only) issues the credit note that refunds the shortfall to the
// card. It runs only after `StripeCouponManager` has actually swapped one
// managed coupon for another on an immediate plan change.
//
// It NEVER throws. Money has already moved by the time this runs, and the
// webhook must still answer 200 — every failure comes back as an outcome the
// lifecycle turns into a 🚨 ping with the manual steps.
// =============================================================================

import type Stripe from "stripe";
import { flagIsDryRun } from "./telegram-groups.js";
import {
  COUPON_SHORTFALL_REASON,
  PLAN_CHANGE_INVOICE_WINDOW_SECONDS,
  decideCouponShortfallRefund,
  pickPlanChangeInvoice,
  type CreditNoteFacts,
  type InvoiceFacts,
  type InvoiceLineFacts,
} from "./coupon-shortfall.js";
import { couponCodeFor } from "./coupon-sync.js";

export interface ShortfallRefundRequest {
  subscriptionId: string;
  /** Managed coupons the subscription carried before the sync's write. */
  previousCouponIds: string[];
  /** The coupon that applies to the new plan, newly attached by that write. */
  addedCouponId: string;
  /** The price the subscription moved TO. */
  newPriceId: string;
  /** Its full-period amount in cents. */
  newPriceUnitAmount: number | null;
  /** When Stripe created the plan-change event — the anchor for the invoice search. */
  eventCreated: Date;
}

export type ShortfallOutcome =
  /** Nothing owed or no qualifying invoice. Console only. */
  | { kind: "none"; reason: string; invoiceId?: string }
  /** Our credit note already exists (redelivered event). Console only. */
  | { kind: "already_refunded"; invoiceId: string; creditNoteId: string }
  /** COUPON_SHORTFALL_REFUND_DRY_RUN on: what we WOULD refund. */
  | { kind: "dry_run"; invoiceId: string; amountCents: number; detail: string }
  | { kind: "refunded"; invoiceId: string; amountCents: number; creditNoteId: string; detail: string }
  /** We deliberately didn't act — Joseph decides. */
  | { kind: "needs_human"; reason: string; invoiceId?: string; amountCents?: number }
  /** A Stripe call failed. */
  | { kind: "failed"; error: string; invoiceId?: string; amountCents?: number };

/** The seam `StripeCouponManager` calls. Must never reject. */
export interface ShortfallRefunder {
  refund(req: ShortfallRefundRequest): Promise<ShortfallOutcome>;
}

/** Anything other than an explicit "false" keeps this in report-only mode. */
export function couponShortfallRefundIsDryRun(
  env: Record<string, string | undefined> = process.env
): boolean {
  return flagIsDryRun("COUPON_SHORTFALL_REFUND_DRY_RUN", env);
}

// -----------------------------------------------------------------------------
// Stripe shape → facts. Basil API: a line's price sits under
// pricing.price_details.price, and proration under parent.subscription_item_details.
// -----------------------------------------------------------------------------

function lineFacts(line: Stripe.InvoiceLineItem): InvoiceLineFacts {
  const price = line.pricing?.price_details?.price as string | { id?: string } | null | undefined;
  const priceId = typeof price === "string" ? price : price?.id ?? null;
  return {
    amount: line.amount ?? 0,
    priceId,
    quantity: line.quantity ?? 1,
    proration: line.parent?.subscription_item_details?.proration === true,
    discountAmount: (line.discount_amounts ?? []).reduce((s, d) => s + (d.amount ?? 0), 0),
  };
}

function invoiceFacts(inv: Stripe.Invoice): InvoiceFacts {
  return {
    id: inv.id as string,
    billingReason: inv.billing_reason ?? null,
    status: inv.status ?? null,
    amountPaid: inv.amount_paid ?? 0,
    created: inv.created,
    currency: inv.currency,
    postPaymentCreditNotesAmount: inv.post_payment_credit_notes_amount ?? 0,
    linesComplete: inv.lines?.has_more !== true,
    lines: (inv.lines?.data ?? []).map(lineFacts),
  };
}

function creditNoteFacts(cn: Stripe.CreditNote): CreditNoteFacts {
  return { id: cn.id, reason: cn.metadata?.reason ?? null };
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class StripeShortfallRefunder implements ShortfallRefunder {
  constructor(
    private readonly stripe: Stripe,
    private readonly dryRun: boolean = couponShortfallRefundIsDryRun()
  ) {}

  async refund(req: ShortfallRefundRequest): Promise<ShortfallOutcome> {
    let invoiceId: string | undefined;
    let amountCents: number | undefined;
    try {
      const eventSeconds = Math.floor(req.eventCreated.getTime() / 1000);
      const window = PLAN_CHANGE_INVOICE_WINDOW_SECONDS;
      const invoices = await this.stripe.invoices.list({
        subscription: req.subscriptionId,
        created: { gte: eventSeconds - window, lte: eventSeconds + window },
        limit: 10,
      });

      const pick = pickPlanChangeInvoice(invoices.data.map(invoiceFacts), eventSeconds);
      if (pick.kind === "none") return { kind: "none", reason: pick.reason };
      if (pick.kind === "unpaid") {
        return {
          kind: "needs_human",
          invoiceId: pick.invoiceId,
          reason: `the plan-change invoice is ${pick.status ?? "unpaid"}, not paid yet — once it is paid, refund the shortfall by hand`,
        };
      }
      if (pick.kind === "ambiguous") {
        return {
          kind: "needs_human",
          reason: `more than one paid plan-change invoice near the event (${pick.invoiceIds.join(", ")}) — not guessing which`,
        };
      }

      invoiceId = pick.invoice.id;
      const [coupon, notes] = await Promise.all([
        this.stripe.coupons.retrieve(req.addedCouponId),
        this.stripe.creditNotes.list({ invoice: invoiceId, limit: 100 }),
      ]);

      const decision = decideCouponShortfallRefund({
        previousCouponIds: req.previousCouponIds,
        addedCouponId: req.addedCouponId,
        coupon: { amountOff: coupon.amount_off ?? null, currency: coupon.currency ?? null },
        newPriceId: req.newPriceId,
        newPriceUnitAmount: req.newPriceUnitAmount,
        invoice: pick.invoice,
        creditNotes: notes.data.map(creditNoteFacts),
      });

      switch (decision.kind) {
        case "nothing_owed":
          return { kind: "none", invoiceId, reason: decision.reason };
        case "already_refunded":
          return { kind: "already_refunded", invoiceId, creditNoteId: decision.creditNoteId };
        case "refuse":
          return {
            kind: "needs_human",
            invoiceId,
            reason: decision.reason,
            ...(decision.amountCents !== undefined ? { amountCents: decision.amountCents } : {}),
          };
        case "refund":
          break;
      }

      amountCents = decision.amountCents;
      if (this.dryRun) {
        return { kind: "dry_run", invoiceId, amountCents, detail: decision.detail };
      }

      const code = couponCodeFor(req.addedCouponId);
      const note = await this.stripe.creditNotes.create(
        {
          invoice: invoiceId,
          lines: [
            {
              type: "custom_line_item",
              description: `Pepperstone discount (${code}) on your plan upgrade`,
              quantity: 1,
              unit_amount: amountCents,
            },
          ],
          // Money back to the card, not a balance credit.
          refund_amount: amountCents,
          memo:
            `Your Pepperstone discount (${code}) applies to your new plan but was not ` +
            `included in the upgrade charge. We have refunded the difference to your card.`,
          metadata: {
            reason: COUPON_SHORTFALL_REASON,
            subscription: req.subscriptionId,
            had_coupons: req.previousCouponIds.map(couponCodeFor).join("+"),
            to_coupon: code,
          },
        },
        // Backstop for a retry within Stripe's 24h key window; the metadata
        // check above covers redeliveries after that.
        { idempotencyKey: `coupon-shortfall:${invoiceId}` }
      );

      return { kind: "refunded", invoiceId, amountCents, creditNoteId: note.id, detail: decision.detail };
    } catch (err) {
      return {
        kind: "failed",
        error: errText(err),
        ...(invoiceId ? { invoiceId } : {}),
        ...(amountCents !== undefined ? { amountCents } : {}),
      };
    }
  }
}
