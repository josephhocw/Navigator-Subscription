// =============================================================================
// STRIPE TRANSLATOR
// =============================================================================
// This file's only job: turn a raw Stripe event into a list of plain "notes"
// describing what happened in subscriber terms.
//
// Input:  a Stripe.Event (something like a checkout.session.completed payload)
// Output: an array of SubscriberAction values — e.g. [{ kind: "RENEWED", ... }]
//
// What this file does NOT do:
//   - It does not read or write the Google Sheet.
//   - It does not send emails.
//   - It does not ping Telegram.
//   - It does not decide whether something is a new subscriber or a returning
//     one — that's the lifecycle's job, because it requires looking at the
//     sheet.
//
// Why this split exists: the lifecycle should be readable and testable without
// any Stripe-specific noise. By the time anything leaves this file, all the
// Stripe types have been turned into plain JavaScript objects.
// =============================================================================

import type Stripe from "stripe";
import { COUPON_CODES, getPlanType, getBillingInterval } from "./plans.js";
import { couponAppliesToPlan } from "./coupon-sync.js";
import type { BillingInterval } from "./annual-pricing.js";

/**
 * A "SubscriberAction" is a labelled note describing one thing that happened
 * to a subscriber. The lifecycle module reads the `kind` field and runs the
 * matching rule.
 *
 * A single Stripe event can produce multiple notes. For example, one
 * `customer.subscription.updated` event might carry a plan change AND a
 * cancellation being scheduled — each becomes its own action.
 */
export type SubscriberAction =
  // A brand-new checkout completed. Lifecycle decides whether this is truly
  // new or a reactivation (by checking if the email already exists).
  | {
      kind: "STARTED";
      email: string;
      name: string;
      currentPlan: string;
      subscriptionPrice: number; // effective price after any coupon
      couponDiscount: boolean;
      couponCode: string | null; // promo code string used at checkout, e.g. "PS125"
      tradingViewUsername: string;
      telegramUsername: string;
      // Mobile number collected by Stripe checkout (phone_number_collection
      // enabled on the payment link). Optional so older payloads/tests without
      // it still type-check; null when the link didn't collect a phone.
      phone?: string | null;
      // True when the checkout produced a subscription in "trialing" status
      // (the free-trial payment links). Drives the trial welcome-email variant.
      isTrial?: boolean;
      stripeSubscriptionId: string;
      periodStart: Date;
      periodEnd: Date;
      // Partner attribution: the ?client_reference_id=... the website appended
      // to the payment link (from a ?ref= landing, e.g. "drwealth"). Null when
      // the checkout carried none — the organic path.
      referralSource: string | null;
      billingInterval: BillingInterval; // "quarter" today; "year" on an annual link checkout
    }
  // A quarterly billing cycle was just charged successfully.
  | {
      kind: "RENEWED";
      stripeSubscriptionId: string;
      periodStart: Date;
      periodEnd: Date;
      // What this invoice actually paid for. Carried so the lifecycle can
      // detect a period-boundary plan change (scheduled downgrade executing)
      // even when this invoice arrives BEFORE the subscription.updated event
      // — Stripe does not guarantee delivery order.
      planType: string | null; // null if the line's price ID is missing or unrecognised
      subscriptionPrice: number; // effective amount paid after any coupon, SGD
      couponDiscount: boolean;
      // Coupon code for col J: "" = no coupon on this invoice; null = the
      // invoice showed a discount but the code couldn't be resolved (leave
      // the sheet cell untouched rather than blanking a real code).
      couponCode: string | null;
      billingInterval: BillingInterval | null; // null when the line's price is unknown
    }
  // A free trial converted to a paid subscription — the subscription went
  // trialing → active on its first successful charge. Fires whether they stayed
  // on the trial plan or downgraded during the trial. Bookkeeping (dates/count)
  // rides on the accompanying RENEWED event; this action carries only what the
  // "welcome, you're now a full subscriber" email needs.
  | {
      kind: "TRIAL_CONVERTED";
      stripeSubscriptionId: string;
      planType: string; // the plan they converted onto (final, after any trial downgrade)
      periodEnd: Date; // next billing date, for the welcome email
      billingInterval: BillingInterval;
    }
  // A trial flipped trialing → active WITHOUT a paid invoice. Two ways here:
  // Stripe billed the cohort's cards after the flip (observed 9 Aug 2026 —
  // flips at 23:59, charges at ~01:00), or a bug/manual edit ended a trial
  // that shouldn't have ended (the 2026-08-03 incident). Either way the
  // welcome is withheld; this marker lets the RENEWED that fires when the
  // money actually lands know it still owes the subscriber their welcome.
  | {
      kind: "TRIAL_CONVERSION_PENDING";
      stripeSubscriptionId: string;
    }
  // The subscriber switched to a different plan. The translator only carries
  // the NEW plan — the lifecycle resolves the old one from the sheet.
  | {
      kind: "PLAN_CHANGED";
      stripeSubscriptionId: string;
      newPlanType: string;
      newSubscriptionPrice: number; // effective price after any coupon
      newCouponDiscount: boolean;
      newCouponCode: string | null; // e.g. "NAV30"; null when no coupon
      // The interval BEFORE and AFTER the change. Same plan + quarter -> year is
      // the annual switch (lifecycle: ANNUAL_SWITCH). previous is null when the
      // old price ID is unknown to plans.ts.
      previousBillingInterval: BillingInterval | null;
      billingInterval: BillingInterval;
      // End of the period the subscription is now in. An anchor-reset annual
      // switch bills with billing_reason=subscription_update, which never emits
      // RENEWED, so this is the only carrier of the new 12-month expiry.
      periodEnd: Date;
      // Amount actually collected by the invoice this update raised (SGD), or
      // null when the update raised no paid invoice (a plain plan change at the
      // period boundary, or a trialist's price swap).
      chargedToday: number | null;
      // When Stripe created this event. Anchors the coupon-shortfall refund's
      // search for the plan-change invoice (a redelivery can arrive hours
      // later, so "now" is the wrong anchor). Absent when an operator script
      // builds the action by hand — the refund is then skipped.
      eventCreated?: Date;
    }
  // A coupon was applied to or removed from an existing subscription by Joseph.
  // No plan change occurred — just the discount changed.
  | {
      kind: "COUPON_CHANGED";
      stripeSubscriptionId: string;
      newSubscriptionPrice: number; // effective price after applying/removing the coupon
      couponDiscount: boolean;
      couponCode: string | null; // e.g. "NAV30"; null when the coupon was removed
    }
  // The subscriber asked to cancel. Access continues until accessEndDate.
  | {
      kind: "CANCELLATION_SCHEDULED";
      stripeSubscriptionId: string;
      accessEndDate: Date;
      cancellationFeedback: string | null;
      cancellationComment: string | null;
      // True when the subscription is still in its free trial — selects the
      // TRIAL_CANCELLATION_SCHEDULED sheet status instead of the paid one.
      // Status-based, unlike ENDED's wasUnconvertedTrial — not evidence of
      // payment or non-payment.
      isTrial?: boolean;
    }
  // The subscription is fully over (period reached its end, or force-cancelled).
  | {
      kind: "ENDED";
      stripeSubscriptionId: string;
      // True when this was a free trial that ended WITHOUT ever charging (the
      // subscriber cancelled during the trial). A paid subscription always
      // charges at checkout, so "never charged" uniquely marks an unconverted
      // trial. Drives the win-back email instead of the normal ended email.
      wasUnconvertedTrial?: boolean;
    }
  // A payment attempt failed. Stripe will retry automatically.
  | {
      kind: "PAYMENT_FAILED";
      stripeSubscriptionId: string;
      attemptCount: number;
      nextAttemptDate: Date | null;
    }
  // The subscriber undid a scheduled cancellation. Access continues uninterrupted.
  | {
      kind: "CANCELLATION_UNDONE";
      stripeSubscriptionId: string;
      // True when the subscription is still in its free trial — selects the
      // TRIAL_ACTIVE sheet status instead of the paid one.
      // Status-based, unlike ENDED's wasUnconvertedTrial — not evidence of
      // payment or non-payment.
      isTrial?: boolean;
    }
  // Stripe sent a second update with the reason/comment the subscriber selected.
  | {
      kind: "CANCELLATION_REASON_RECEIVED";
      stripeSubscriptionId: string;
      cancellationFeedback: string | null;
      cancellationComment: string | null;
    }
  // A downgrade was scheduled via the customer portal. The current plan doesn't
  // change yet — it takes effect at period end when the schedule phase executes.
  | {
      kind: "DOWNGRADE_SCHEDULED";
      stripeSubscriptionId: string;
      currentPlanType: string;
      pendingPlanType: string;
      periodEnd: number; // Unix timestamp — when the downgrade executes
    }
  // The subscriber cancelled a previously scheduled downgrade. The subscription
  // schedule was released; the current plan stays in effect.
  | {
      kind: "DOWNGRADE_UNDONE";
      stripeSubscriptionId: string;
      currentPlanType: string;  // plan they're keeping
      pendingPlanType: string;  // plan they were going to be moved to (now cancelled)
    };

/**
 * The single entry point. Takes a Stripe event, decides which translator to
 * run based on the event type, and returns 0..N actions.
 *
 * Why is it allowed to take a `stripe` client?
 *   `checkout.session.completed` doesn't include the full subscription on the
 *   event payload, so we need to call Stripe to retrieve it. That's a
 *   Stripe-API concern, so it belongs on the translator side of the seam.
 */
export async function translate(
  event: Stripe.Event,
  stripe: Stripe
): Promise<SubscriberAction[]> {
  switch (event.type) {
    case "checkout.session.completed":
      return translateCheckoutCompleted(event, stripe);
    case "invoice.payment_succeeded":
      return translateInvoicePaymentSucceeded(event, stripe);
    case "invoice.payment_failed":
      return translateInvoicePaymentFailed(event);
    case "customer.subscription.updated":
      return translateSubscriptionUpdated(event, stripe);
    case "customer.subscription.deleted":
      return translateSubscriptionDeleted(event, stripe);
    default:
      // Any other event type we don't care about — return empty.
      return [];
  }
}

// =============================================================================
// checkout.session.completed → STARTED
// Fires when a new subscriber finishes Stripe checkout.
// =============================================================================
async function translateCheckoutCompleted(
  event: Stripe.Event,
  stripe: Stripe
): Promise<SubscriberAction[]> {
  const session = event.data.object as Stripe.Checkout.Session;

  // We only handle subscription checkouts. One-time payments (if we ever
  // add them) are ignored here.
  if (session.mode !== "subscription") return [];

  // Pull the subscription ID off the session. It can come as a string or an
  // expanded object, so idFrom() normalises to a string.
  const subscriptionId = idFrom(session.subscription);
  if (!subscriptionId) {
    throw new Error(`Checkout session ${session.id} missing subscription`);
  }

  // The session doesn't carry the full subscription details (price, period),
  // so we fetch the subscription from Stripe. Expand discounts so we can
  // compute the effective price when a coupon was used at checkout.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ["discounts", "discounts.promotion_code"],
  });
  const price = subscription.items.data[0]?.price;
  if (!price?.id) throw new Error(`No price ID on subscription ${subscriptionId}`);
  const currentPlan = getPlanType(price.id);  // e.g. "US" or "ALL_MARKETS"
  const subscriptionPrice = effectivePrice(price.unit_amount ?? 0, subscription.discounts, currentPlan);
  const couponDiscount = subscription.discounts.length > 0;
  const couponCode = couponCodeFromDiscounts(subscription.discounts, currentPlan);

  // Email and name: Stripe puts them in different places depending on the
  // checkout flow. Fall through the most-reliable sources.
  const email =
    session.customer_email || session.customer_details?.email || "";
  const name = session.customer_details?.name || email || "Unknown";

  // Custom fields collected during checkout (TradingView + Telegram usernames).
  const { tvUsername, tgUsername } = parseCustomFields(session);

  // Mobile number — present when the payment link has phone_number_collection
  // enabled (the trial links do; older links may not).
  const phone = session.customer_details?.phone ?? null;

  // Partner attribution. The website appends ?client_reference_id=<ref> to the
  // payment-link URL when the visitor originally landed with ?ref=<partner>.
  // Fallback (2026-07-28): partner-cohort payment links bake the ref into
  // subscription_data.metadata.ref, so a bare link shared without the URL
  // param still attributes (col T, admin ping, trial-email date variant).
  // Stamp it onto the subscription's metadata too, so the attribution survives
  // outside the sheet and every later object (renewal invoices, portal events)
  // can be traced back to the partner straight from Stripe. Best-effort: a
  // failed metadata write must never fail the webhook (Stripe would redeliver
  // and re-run side effects).
  const referralSource =
    session.client_reference_id?.trim() ||
    subscription.metadata?.ref?.trim() ||
    null;
  if (referralSource && subscription.metadata?.ref !== referralSource) {
    try {
      await stripe.subscriptions.update(subscriptionId, {
        metadata: { ...subscription.metadata, ref: referralSource },
      });
    } catch (err) {
      console.warn(
        `Could not stamp metadata.ref="${referralSource}" on ${subscriptionId}: ${err}`
      );
    }
  }

  // Period dates. current_period_end lives on the subscription item in the
  // basil API; we fall back to calculating it from the price's recurring
  // interval if the item value is somehow missing.
  const periodStart = new Date(subscription.start_date * 1000);
  const periodEndSeconds =
    subscriptionPeriodEnd(subscription) || calculatePeriodEnd(subscription);
  const periodEnd = periodEndSeconds
    ? new Date(periodEndSeconds * 1000)
    : periodStart;

  return [
    {
      kind: "STARTED",
      email,
      name,
      currentPlan,
      subscriptionPrice,
      couponDiscount,
      couponCode,
      tradingViewUsername: tvUsername,
      telegramUsername: tgUsername,
      phone,
      isTrial: subscription.status === "trialing",
      stripeSubscriptionId: subscriptionId,
      periodStart,
      periodEnd,
      referralSource,
      billingInterval: getBillingInterval(price.id),
    },
  ];
}

// =============================================================================
// invoice.payment_succeeded → RENEWED (renewal cycles only)
// =============================================================================
// This event fires for both new-sub payments AND renewals. We only want
// renewals — the new-sub case is already covered by checkout.session.completed.
// Stripe tags the difference in `billing_reason`.
async function translateInvoicePaymentSucceeded(
  event: Stripe.Event,
  stripe: Stripe
): Promise<SubscriberAction[]> {
  const invoice = event.data.object as Stripe.Invoice;
  if (invoice.billing_reason !== "subscription_cycle") return [];

  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return [];

  // Stripe API 2025-08-27 moved per-cycle period dates from invoice top-level
  // (which now spans all line items) to the line item itself. Prefer the line
  // item's period; fall back to invoice top-level for older API versions.
  const { start, end } = invoicePeriod(invoice);

  // Which plan did this invoice charge for? On basil the line's price ID lives
  // at pricing.price_details.price; older API shapes had an expanded price
  // object. An unknown/missing price becomes null rather than an error — a
  // renewal must still be recorded even if the price ID isn't in plans.ts.
  const line = invoice.lines?.data?.[0];
  const linePriceId =
    line?.pricing?.price_details?.price ??
    (line as unknown as { price?: { id?: string } } | undefined)?.price?.id ??
    null;
  let planType: string | null = null;
  if (linePriceId) {
    try {
      planType = getPlanType(linePriceId);
    } catch {
      planType = null;
    }
  }

  let billingInterval: BillingInterval | null = null;
  if (planType && linePriceId) billingInterval = getBillingInterval(linePriceId);

  const couponDiscount = (invoice.total_discount_amounts ?? []).some(
    (d) => d.amount > 0
  );

  // Resolve the coupon code for col J. The invoice payload only carries
  // discount IDs, so the code comes from the subscription's expanded
  // discounts. "" = no coupon; null = discounted but unresolvable (a failed
  // fetch) — the lifecycle then leaves col J untouched instead of blanking
  // a real code.
  let couponCode: string | null = "";
  if (couponDiscount) {
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId, {
        expand: ["discounts", "discounts.promotion_code"],
      });
      couponCode = couponCodeFromDiscounts(sub.discounts, planType ?? undefined);
    } catch {
      couponCode = null;
    }
  }

  return [
    {
      kind: "RENEWED",
      stripeSubscriptionId: subscriptionId,
      periodStart: new Date(start * 1000),
      periodEnd: new Date(end * 1000),
      planType,
      // invoice.total is the post-discount amount in cents.
      subscriptionPrice: (invoice.total ?? 0) / 100,
      couponDiscount,
      couponCode,
      billingInterval,
    },
  ];
}

// =============================================================================
// invoice.payment_failed → PAYMENT_FAILED
// =============================================================================
function translateInvoicePaymentFailed(
  event: Stripe.Event
): SubscriberAction[] {
  const invoice = event.data.object as Stripe.Invoice;
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return [];

  return [
    {
      kind: "PAYMENT_FAILED",
      stripeSubscriptionId: subscriptionId,
      attemptCount: invoice.attempt_count ?? 1,
      // next_payment_attempt is null when Stripe has given up retrying.
      nextAttemptDate: invoice.next_payment_attempt
        ? new Date(invoice.next_payment_attempt * 1000)
        : null,
    },
  ];
}

// =============================================================================
// customer.subscription.updated → 0..N actions
// =============================================================================
// This is the busiest event. One update can describe multiple changes at once:
//   - a plan switch (immediate)
//   - a downgrade scheduled (via Stripe subscription schedule)
//   - the customer scheduling a cancellation
// We emit a separate action for each. The lifecycle will apply them in order.
/**
 * Did the invoice behind a trial→active flip actually get paid?
 *
 * Only a `paid` invoice counts. A trial ended by an API or schedule write
 * leaves a `draft` (or later `void`) invoice, which must never be read as a
 * conversion — see the incident note at the call site. Unknown or unreadable
 * invoices return false: the cost of a missed welcome email is a message we can
 * resend, the cost of a false one is telling a subscriber they have been
 * charged when they have not.
 */
async function trialConversionWasPaid(
  stripe: Stripe,
  subscription: Stripe.Subscription
): Promise<boolean> {
  const ref = subscription.latest_invoice;
  const invoiceId = typeof ref === "string" ? ref : ref?.id;
  if (!invoiceId) return false;
  try {
    const invoice = await stripe.invoices.retrieve(invoiceId);
    return invoice.status === "paid";
  } catch {
    return false;
  }
}

async function translateSubscriptionUpdated(
  event: Stripe.Event,
  stripe: Stripe
): Promise<SubscriberAction[]> {
  const subscription = event.data.object as Stripe.Subscription;
  // `previous_attributes` tells us what changed. If a field is in here, it
  // means it had a different value before this update.
  // Two casts: one to Stripe types (for typed field access), one to a plain
  // record (for arbitrary key presence checks like `'schedule' in prevAttr`).
  const previous = (event.data.previous_attributes ||
    {}) as Partial<Stripe.Subscription>;
  const prevAttr = (event.data.previous_attributes ?? {}) as Record<string, unknown>;

  const actions: SubscriberAction[] = [];

  // A trial ending flips the subscription from "trialing" to "active". This
  // flag means only that the flip happened — NOT that the subscriber paid.
  const statusFlippedFromTrial =
    prevAttr["status"] === "trialing" && subscription.status === "active";

  // Whether that flip was actually backed by money.
  //
  // The original code treated the flip alone as proof of conversion, reasoning
  // that a failed charge lands in past_due rather than active. That is true of
  // charges — but a trial can also be ended WITHOUT any charge, by an API or
  // subscription-schedule write. On 2026-08-03 that happened to two live
  // trialists, and each was emailed "you're now a full subscriber", with the
  // announcement channel and signal groups revealed, three weeks before their
  // trial was due to end and without a cent being taken.
  //
  // So the email now requires a PAID invoice, not a status transition. A trial
  // conversion is a payment event; treating it as a status event is what let
  // the system tell two people they had bought something they had not.
  const isTrialConversion =
    statusFlippedFromTrial && (await trialConversionWasPaid(stripe, subscription));

  if (statusFlippedFromTrial && !isTrialConversion) {
    // Loud, because the subscriber is now "active" without having paid. Either
    // Stripe simply hasn't billed the card yet (cohort trial ends: flip at the
    // deadline, charge up to an hour later) — the marker below defers the
    // welcome to the RENEWED that fires when payment lands — or a bug/manual
    // edit ended a trial by mistake and no charge is coming at all.
    console.error(
      `[trial] ${subscription.id} left trialing without a paid invoice — ` +
        `conversion email deferred to payment. Check whether the trial was ended by mistake.`
    );
    actions.push({
      kind: "TRIAL_CONVERSION_PENDING",
      stripeSubscriptionId: subscription.id,
    });
  }

  // ---- Trial converted: status went trialing → active AND was paid. -------
  // Independent of any plan change, so it also covers trialists who downgraded
  // during the trial. We resolve the plan from the current price; if it's
  // unrecognised we skip (the welcome needs a known plan for its group links).
  if (isTrialConversion) {
    const priceId = subscription.items.data[0]?.price?.id;
    let convertedPlan: string | null = null;
    if (priceId) {
      try {
        convertedPlan = getPlanType(priceId);
      } catch {
        convertedPlan = null;
      }
    }
    if (convertedPlan) {
      const periodEndSeconds =
        subscriptionPeriodEnd(subscription) || calculatePeriodEnd(subscription);
      actions.push({
        kind: "TRIAL_CONVERTED",
        stripeSubscriptionId: subscription.id,
        planType: convertedPlan,
        periodEnd: periodEndSeconds ? new Date(periodEndSeconds * 1000) : new Date(),
        billingInterval: getBillingInterval(priceId as string),
      });
    }
  }

  // ---- Plan change: the `items` array changed. ----------------------------
  // Guard against false positives: `items` also appears in previous_attributes
  // when only a nested field changed (e.g. the item's period at trial→active
  // conversion), with the SAME price. Only treat it as a plan change when the
  // price ID actually changed, and never on a trial conversion (handled above).
  const prevPriceRef = (previous.items?.data?.[0]?.price ?? null) as
    | string
    | { id?: string }
    | null;
  const oldPriceId = typeof prevPriceRef === "string" ? prevPriceRef : prevPriceRef?.id;
  // Suppression keyed on the STATUS FLIP, not on payment: at trial→active
  // Stripe reports `items` with an unchanged price (the item's period moved),
  // and that is a false positive whether or not the conversion was paid.
  if (previous.items && !statusFlippedFromTrial) {
    const newPrice = subscription.items.data[0]?.price;
    if (newPrice?.id && newPrice.id !== oldPriceId) {
      // Fetch with expanded discounts to get the accurate effective price.
      const subWithDiscounts = await stripe.subscriptions.retrieve(subscription.id, {
        expand: ["discounts", "discounts.promotion_code", "latest_invoice"],
      });
      let previousBillingInterval: BillingInterval | null = null;
      if (oldPriceId) {
        try {
          previousBillingInterval = getBillingInterval(oldPriceId);
        } catch {
          previousBillingInterval = null;
        }
      }
      const latest = subWithDiscounts.latest_invoice as
        | { status?: string | null; billing_reason?: string | null; amount_paid?: number | null }
        | string
        | null;
      // amount_paid, not total: a credit balance lowers what is actually
      // collected, and that is what the preview's amount_due promised.
      const chargedToday =
        latest &&
        typeof latest === "object" &&
        latest.billing_reason === "subscription_update" &&
        latest.status === "paid" &&
        typeof latest.amount_paid === "number"
          ? latest.amount_paid / 100
          : null;
      const periodEndSeconds =
        subscriptionPeriodEnd(subscription) || calculatePeriodEnd(subscription);
      actions.push({
        kind: "PLAN_CHANGED",
        stripeSubscriptionId: subscription.id,
        newPlanType: getPlanType(newPrice.id),
        newSubscriptionPrice: effectivePrice(
          newPrice.unit_amount ?? 0,
          subWithDiscounts.discounts,
          getPlanType(newPrice.id)
        ),
        newCouponDiscount: subWithDiscounts.discounts.length > 0,
        newCouponCode: couponCodeFromDiscounts(subWithDiscounts.discounts, getPlanType(newPrice.id)),
        previousBillingInterval,
        billingInterval: getBillingInterval(newPrice.id),
        periodEnd: periodEndSeconds ? new Date(periodEndSeconds * 1000) : new Date(),
        chargedToday,
        ...(typeof event.created === "number" ? { eventCreated: new Date(event.created * 1000) } : {}),
      });
    }
  }

  // ---- Coupon applied or removed (discount-only update) -------------------
  // Fires when Joseph manually applies the Pepperstone discount (or removes it)
  // on an existing subscription. Items don't change — only `discounts` does.
  if ("discounts" in prevAttr && !previous.items) {
    const subWithDiscounts = await stripe.subscriptions.retrieve(subscription.id, {
      expand: ["discounts", "discounts.promotion_code"],
    });
    const hasCoupon = subWithDiscounts.discounts.length > 0;
    const newPrice = subWithDiscounts.items.data[0]?.price;
    actions.push({
      kind: "COUPON_CHANGED",
      stripeSubscriptionId: subscription.id,
      newSubscriptionPrice: effectivePrice(
        newPrice?.unit_amount ?? 0,
        subWithDiscounts.discounts,
        planOfPriceId(newPrice?.id) ?? undefined
      ),
      couponDiscount: hasCoupon,
      couponCode: couponCodeFromDiscounts(subWithDiscounts.discounts, planOfPriceId(newPrice?.id) ?? undefined),
    });
  }

  // ---- Downgrade scheduled (subscription schedule attached) ---------------
  // When the customer portal queues a downgrade, Stripe attaches a subscription
  // schedule instead of changing the items immediately. The schedule's next phase
  // holds the pending (lower) plan. Items only change when the phase executes at
  // period end — that fires another customer.subscription.updated, which the
  // existing `previous.items` check above handles as a normal PLAN_CHANGED.
  //
  // Detection: `schedule` in previous_attributes was null, now it has an ID.
  // Guard: only emit if items didn't change simultaneously (they can't in the
  // customer portal flow, but be defensive).
  const prevScheduleWasNull =
    "schedule" in prevAttr && prevAttr["schedule"] === null;
  const newScheduleId = prevScheduleWasNull
    ? idFrom(subscription.schedule as string | { id: string } | null)
    : null;

  if (newScheduleId && !previous.items) {
    try {
      const schedule = await stripe.subscriptionSchedules.retrieve(newScheduleId);
      const nextPhase = schedule.phases[1];
      const pendingPriceRef = nextPhase?.items[0]?.price;
      const pendingPriceId =
        typeof pendingPriceRef === "string"
          ? pendingPriceRef
          : (pendingPriceRef as { id?: string } | undefined)?.id;

      const currentPriceId = subscription.items.data[0]?.price?.id;

      // A next phase carrying the SAME price as the live subscription is not a
      // downgrade — nothing changes at the boundary. It is the transient state
      // Stripe leaves behind when a schedule is created with `from_subscription`:
      // that call REFUSES `phases`, so phase 1 is born as a copy of the current
      // plan and a second request has to rewrite it. This event fires on the
      // first request, before the rewrite lands. Reading it mailed YAP KIN FUNG
      // "downgrading to All Markets" while he was moving to US Market (2026-08-09),
      // and pointed the coupon sync at the OLD tier — which on a coupon holder
      // would have written the wrong discount into the phases.
      // The customer portal writes the real target atomically, so a genuine
      // portal downgrade never looks like this. Arrange manual downgrades with
      // `scripts/schedule-downgrade.mts`, which rewrites the phase and THEN
      // dispatches the action with the true pending plan.
      if (pendingPriceId && pendingPriceId === currentPriceId) {
        console.log(
          `Schedule ${newScheduleId} attached to ${subscription.id} with an unchanged next-phase price (${pendingPriceId}) — no downgrade to report yet.`
        );
      } else if (pendingPriceId) {
        // phases[0].end_date is when the current (pre-downgrade) phase ends —
        // the most authoritative "when the downgrade executes" value. Fall back
        // to the subscription item's current_period_end if the schedule phase
        // date is absent.
        const phaseEndDate = schedule.phases[0]?.end_date;
        const periodEnd =
          typeof phaseEndDate === "number" && phaseEndDate > 0
            ? phaseEndDate
            : subscriptionPeriodEnd(subscription) || 0;
        actions.push({
          kind: "DOWNGRADE_SCHEDULED",
          stripeSubscriptionId: subscription.id,
          currentPlanType: currentPriceId ? getPlanType(currentPriceId) : "UNKNOWN",
          pendingPlanType: getPlanType(pendingPriceId),
          periodEnd,
        });
      }
    } catch (err) {
      // Schedule fetch failed or price ID unrecognised — skip quietly.
      console.warn(
        `Could not resolve pending plan for schedule ${newScheduleId}: ${err}`
      );
    }
  }

  // ---- Downgrade cancelled (subscription schedule detached) ---------------
  // When the subscriber cancels a queued downgrade in the portal, Stripe releases
  // the schedule — `schedule` goes from an ID back to null. Items do NOT change
  // at this point (the plan was never swapped), so we guard on !previous.items to
  // avoid misfiring when the downgrade actually executes (which also clears the
  // schedule but does change items).
  const prevScheduleWasSet =
    "schedule" in prevAttr && prevAttr["schedule"] !== null;
  const scheduleNowNull = subscription.schedule === null;

  if (prevScheduleWasSet && scheduleNowNull && !previous.items) {
    // Two cases produce this pattern:
    //   A) Subscriber manually cancels a pending downgrade → subscription items unchanged
    //   B) Downgrade schedule ran to completion → items already swapped by a prior event
    //
    // Stripe's schedule status is "released" in BOTH cases (end_behavior: "release"
    // means the schedule is released when the final phase executes, not "completed"),
    // so status alone can't distinguish them.
    //
    // Reliable discriminator: compare the subscription's current price ID against the
    // schedule's target (phase 1) price ID. If they match, the downgrade already
    // executed — PLAN_CHANGED handled it, nothing to do here. If they don't match,
    // the subscriber cancelled the pending downgrade — emit DOWNGRADE_UNDONE.
    const oldScheduleId = prevAttr["schedule"] as string;
    try {
      const oldSchedule = await stripe.subscriptionSchedules.retrieve(oldScheduleId);
      const currentPriceRef = oldSchedule.phases[0]?.items[0]?.price;
      const pendingPriceRef = oldSchedule.phases[1]?.items[0]?.price;
      const currentPriceId = typeof currentPriceRef === "string" ? currentPriceRef : (currentPriceRef as { id?: string } | undefined)?.id;
      const pendingPriceId = typeof pendingPriceRef === "string" ? pendingPriceRef : (pendingPriceRef as { id?: string } | undefined)?.id;

      const currentSubPriceId = subscription.items.data[0]?.price?.id;
      if (pendingPriceId && currentSubPriceId === pendingPriceId) {
        // Subscription is already on the target plan — downgrade executed, skip.
      } else {
        actions.push({
          kind: "DOWNGRADE_UNDONE",
          stripeSubscriptionId: subscription.id,
          currentPlanType: currentPriceId ? getPlanType(currentPriceId) : (currentSubPriceId ? getPlanType(currentSubPriceId) : "UNKNOWN"),
          pendingPlanType: pendingPriceId ? getPlanType(pendingPriceId) : "UNKNOWN",
        });
      }
    } catch (err) {
      console.warn(`Could not fetch old schedule ${oldScheduleId} to classify release: ${err}`);
      // Err on the side of silence — a false DOWNGRADE_UNDONE is more disruptive
      // than missing one.
    }
  }

  // ---- Cancellation scheduled / undone ------------------------------------
  // Stripe uses one of two mechanisms depending on portal configuration:
  //   1. cancel_at changes from null to a timestamp (current portal behavior)
  //   2. cancel_at_period_end flips to true (older behavior)
  // We detect both for scheduling, and the reverse for undoing.
  // A third case: the cancellation date is MOVED (by hand in the dashboard/API,
  // e.g. a period-end cancel brought forward to an agreed date). Stripe then clears
  // cancel_at_period_end in the same write while cancel_at still holds a date, so an
  // undo is only real when no cancellation is left at all (2026-12-01: moving
  // YAP KIN FUNG's 9 Feb cancel to 10 Dec read as an undo — sheet set back to
  // ACTIVE and a "your subscription is still active" email went out).
  const stillCancelling = !!subscription.cancel_at || subscription.cancel_at_period_end === true;
  const cancelViaAt =
    "cancel_at" in prevAttr && prevAttr["cancel_at"] === null && !!subscription.cancel_at;
  const cancelViaPeriodEnd =
    "cancel_at_period_end" in prevAttr && subscription.cancel_at_period_end === true;
  const rescheduledViaAt =
    "cancel_at" in prevAttr &&
    prevAttr["cancel_at"] !== null &&
    !!subscription.cancel_at &&
    prevAttr["cancel_at"] !== subscription.cancel_at;
  const undoViaAt =
    "cancel_at" in prevAttr && prevAttr["cancel_at"] !== null && subscription.cancel_at === null &&
    !stillCancelling;
  const undoViaPeriodEnd =
    "cancel_at_period_end" in prevAttr && subscription.cancel_at_period_end === false &&
    !stillCancelling;

  if (cancelViaAt || cancelViaPeriodEnd || rescheduledViaAt) {
    const accessEndSeconds =
      subscription.cancel_at ||
      subscriptionPeriodEnd(subscription) ||
      calculatePeriodEnd(subscription);
    if (accessEndSeconds) {
      actions.push({
        kind: "CANCELLATION_SCHEDULED",
        stripeSubscriptionId: subscription.id,
        accessEndDate: new Date(accessEndSeconds * 1000),
        cancellationFeedback: subscription.cancellation_details?.feedback ?? null,
        cancellationComment: subscription.cancellation_details?.comment ?? null,
        isTrial: subscription.status === "trialing",
      });
    }
  } else if ((undoViaAt || undoViaPeriodEnd) && !isSamePlanAnnualSwitch(actions, oldPriceId)) {
    // A same-plan quarter -> year switch clears any scheduled cancellation in
    // the same write; the lifecycle's ANNUAL_SWITCH path owns that status flip
    // and the email, so no CANCELLATION_UNDONE for that event.
    actions.push({
      kind: "CANCELLATION_UNDONE",
      stripeSubscriptionId: subscription.id,
      isTrial: subscription.status === "trialing",
    });
  }

  // ---- Cancellation reason received (second event after scheduling) -------
  // When a subscriber picks a cancellation reason in the portal, Stripe fires a
  // second customer.subscription.updated with only cancellation_details changed.
  // The subscription is already marked for cancellation (cancel_at is set or
  // cancel_at_period_end is true), so none of the cancellation-scheduled guards
  // above will fire — this block catches the reason update separately.
  if (
    "cancellation_details" in prevAttr &&
    (subscription.cancel_at || subscription.cancel_at_period_end) &&
    !cancelViaAt && !cancelViaPeriodEnd && !rescheduledViaAt && !undoViaAt && !undoViaPeriodEnd
  ) {
    actions.push({
      kind: "CANCELLATION_REASON_RECEIVED",
      stripeSubscriptionId: subscription.id,
      cancellationFeedback: subscription.cancellation_details?.feedback ?? null,
      cancellationComment: subscription.cancellation_details?.comment ?? null,
    });
  }

  return actions;
}

// =============================================================================
// customer.subscription.deleted → ENDED
// The subscription is fully over (either ran to its access-end date, or
// someone force-cancelled it in the Stripe dashboard).
// =============================================================================
async function translateSubscriptionDeleted(
  event: Stripe.Event,
  stripe: Stripe
): Promise<SubscriberAction[]> {
  const subscription = event.data.object as Stripe.Subscription;

  // Distinguish a trial that ended without ever converting (subscriber cancelled
  // during the trial → win-back email) from any normal cancellation. A paid
  // subscription always charges at checkout, so "had a trial AND never charged"
  // uniquely identifies an unconverted trial. Only worth an API call when the
  // subscription actually had a trial; a failed lookup falls back to "normal
  // ended" (never a false win-back).
  let wasUnconvertedTrial = false;
  if (subscription.trial_end) {
    try {
      const invoices = await stripe.invoices.list({
        subscription: subscription.id,
        limit: 100,
      });
      const everCharged = invoices.data.some((inv) => (inv.amount_paid ?? 0) > 0);
      wasUnconvertedTrial = !everCharged;
    } catch (err) {
      console.warn(
        `Could not check charge history for ${subscription.id}; treating as a normal cancellation: ${err}`
      );
    }
  }

  return [
    {
      kind: "ENDED",
      stripeSubscriptionId: subscription.id,
      wasUnconvertedTrial,
    },
  ];
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * The discounts that actually reduce a charge for `planType`.
 *
 * NAV21 / NAV30 are product-restricted in Stripe (single-market vs. combo/All
 * Markets) and since 2026-11-23 a quarterly Pepperstone subscriber carries BOTH,
 * so "the first discount" is no longer the one that applies. Every other
 * coupon is unrestricted. Unexpanded discounts (bare id strings) are skipped.
 * With no planType, every expanded discount counts (legacy callers).
 */
function applicableDiscounts(
  discounts: Array<string | Stripe.Discount> | null | undefined,
  planType: string | null | undefined
): Stripe.Discount[] {
  return (discounts ?? []).filter((d): d is Stripe.Discount => {
    if (typeof d === "string" || !d.coupon) return false;
    return planType === undefined ? true : couponAppliesToPlan(d.coupon.id, planType);
  });
}

/**
 * Returns the effective price after the discounts that apply to `planType`.
 * Accepts the `discounts` array from the basil API (each element may be an
 * unexpanded ID string or a full Stripe.Discount object).
 *
 * Stripe takes fixed amounts off first and percentages after (verified in test
 * mode: All Markets $417 − NAV30 $30, then EARLY10 10% = $348.30), so that is
 * the order here. `amount_off` is in cents, same unit as unit_amount.
 */
export function effectivePrice(
  unitAmountCents: number,
  discounts: Array<string | Stripe.Discount> | null | undefined,
  planType?: string | null
): number {
  const applicable = applicableDiscounts(discounts, planType);
  let cents = unitAmountCents;
  for (const d of applicable) if (d.coupon?.amount_off) cents -= d.coupon.amount_off;
  cents = Math.max(0, cents);
  for (const d of applicable) {
    if (d.coupon?.percent_off) cents = Math.round(cents * (1 - d.coupon.percent_off / 100));
  }
  return cents / 100;
}

/**
 * Resolve the coupon code text (col J, e.g. "NAV30") from a subscription's
 * expanded discounts: the codes of the discounts that APPLY to `planType`,
 * joined with " + " (so the pair on All Markets reads "NAV30", and with the
 * early-bird extra "NAV30 + Early sign-up 10% (first quarter)"). When nothing
 * applies (a pre-pair wrong-tier coupon), the first discount's code is shown
 * so the cell still says a coupon is attached.
 *
 * Per-discount resolution order:
 *   1. the promotion code redeemed at checkout (requires
 *      "discounts.promotion_code" in the expand list) — it IS the short code;
 *   2. the COUPON_CODES map — manually-applied coupons carry no promotion
 *      code, so known coupon IDs map to their code here;
 *   3. the coupon's name, then its ID.
 * Returns null when there is no discount (or none is expanded).
 */
export function couponCodeFromDiscounts(
  discounts: Array<string | Stripe.Discount> | null | undefined,
  planType?: string | null
): string | null {
  const codeOf = (d: Stripe.Discount): string | null => {
    const promo = d.promotion_code;
    if (promo && typeof promo !== "string") return promo.code;
    const coupon = d.coupon;
    if (!coupon) return null;
    return COUPON_CODES[coupon.id] ?? coupon.name ?? coupon.id;
  };
  const applicable = applicableDiscounts(discounts, planType).map(codeOf).filter((c): c is string => !!c);
  if (applicable.length) return [...new Set(applicable)].join(" + ");
  const first = applicableDiscounts(discounts, undefined)[0];
  return first ? codeOf(first) : null;
}

/** Plan for a price id, or null when plans.ts doesn't know it. */
function planOfPriceId(priceId: string | null | undefined): string | null {
  if (!priceId) return null;
  try {
    return getPlanType(priceId);
  } catch {
    return null;
  }
}

/**
 * Did this event already produce a same-plan quarter -> year PLAN_CHANGED
 * (the annual switch)? The lifecycle routes that to ANNUAL_SWITCH, which also
 * undoes any scheduled cancellation the switch cleared.
 */
function isSamePlanAnnualSwitch(actions: SubscriberAction[], oldPriceId: string | undefined): boolean {
  if (!oldPriceId) return false;
  let oldPlanType: string;
  try {
    oldPlanType = getPlanType(oldPriceId);
  } catch {
    return false;
  }
  return actions.some(
    (a) =>
      a.kind === "PLAN_CHANGED" &&
      a.previousBillingInterval === "quarter" &&
      a.billingInterval === "year" &&
      a.newPlanType === oldPlanType
  );
}

/**
 * Stripe IDs sometimes arrive as bare strings, sometimes as expanded objects
 * with `{ id: "..." }`. This normalises to a string (or null).
 */
function idFrom(
  ref: string | { id: string } | null | undefined
): string | null {
  if (!ref) return null;
  return typeof ref === "string" ? ref : ref.id;
}

/**
 * Get the subscription ID from an invoice. On the basil API the ID lives at
 * `invoice.parent.subscription_details.subscription` (top-level `subscription`
 * was removed). Returning null is fine — callers early-out.
 */
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  return idFrom(invoice.parent?.subscription_details?.subscription ?? null);
}

/**
 * On the basil API, `current_period_end` (and `current_period_start`) moved
 * off the subscription top level onto the individual subscription items. For
 * single-item subscriptions (everything we sell), the first item's value is
 * the canonical answer.
 */
function subscriptionPeriodEnd(subscription: Stripe.Subscription): number | null {
  return subscription.items?.data?.[0]?.current_period_end ?? null;
}

/**
 * Get the billing period start/end for an invoice.
 *
 * From API 2025-08-27, invoice-level `period_start` / `period_end` cover the
 * full range across all line items (which for a renewal can stretch back to
 * the original subscription start). The current cycle lives on the line item.
 * Prefer the line item's period; fall back to invoice top-level for older
 * API versions.
 */
function invoicePeriod(invoice: Stripe.Invoice): { start: number; end: number } {
  const linePeriod = invoice.lines?.data?.[0]?.period;
  if (linePeriod?.start && linePeriod?.end) {
    return { start: linePeriod.start, end: linePeriod.end };
  }
  return { start: invoice.period_start, end: invoice.period_end };
}

/**
 * Parse the TradingView and Telegram usernames out of a checkout session.
 *
 * Two formats are accepted (the live Stripe form has changed shape once):
 *   1. Two separate custom fields with keys like "tradingview_username" and
 *      "telegram_username".
 *   2. A single field with a comma-separated value: "tvUsername, tgUsername".
 */
function parseCustomFields(
  session: Stripe.Checkout.Session
): { tvUsername: string; tgUsername: string } {
  const fields = session.custom_fields;
  if (!fields?.length) return { tvUsername: "", tgUsername: "" };

  const tvField = fields.find((f) => f.key.includes("tradingview"));
  const tgField = fields.find((f) => f.key.includes("telegram"));

  // Format #1: separate fields found by key.
  if (tvField || tgField) {
    return {
      tvUsername: tvField?.text?.value?.trim() || "",
      tgUsername: tgField?.text?.value?.trim() || "",
    };
  }

  // Format #2: fallback to splitting the first field's value on a comma.
  const combined = fields[0]?.text?.value || "";
  const parts = combined.split(",");
  return {
    tvUsername: parts[0]?.trim() || "",
    tgUsername: parts[1]?.trim() || "",
  };
}

/**
 * Fallback for when `current_period_end` is missing on a subscription.
 * Walks the price's recurring interval forward from start_date and returns
 * the resulting Unix timestamp.
 *
 * Used only as a safety net — Stripe almost always sets current_period_end.
 */
function calculatePeriodEnd(subscription: Stripe.Subscription): number | null {
  const item = subscription.items?.data?.[0];
  if (!item?.price?.recurring) return null;

  const { interval, interval_count } = item.price.recurring;
  const start = new Date(subscription.start_date * 1000);

  switch (interval) {
    case "day":
      start.setDate(start.getDate() + interval_count);
      break;
    case "week":
      start.setDate(start.getDate() + interval_count * 7);
      break;
    case "month":
      start.setMonth(start.getMonth() + interval_count);
      break;
    case "year":
      start.setFullYear(start.getFullYear() + interval_count);
      break;
  }

  return Math.floor(start.getTime() / 1000);
}
