// =============================================================================
// STRIPE WEBHOOK — THE EDGE
// =============================================================================
// This is the front door. When Stripe sends a webhook event (new sub, renewal,
// cancellation, etc.) it hits this file first.
//
// Job of this file (and ONLY this file):
//   1. Make sure the request is really from Stripe (signature check).
//   2. Read the raw body Stripe sent.
//   3. Hand the event to the translator.
//   4. Hand each resulting "note" (SubscriberAction) to the lifecycle.
//   5. If anything blows up, ping Joseph on Telegram so he knows.
//
// What this file does NOT do:
//   - It does not contain any subscription rules.
//   - It does not talk to the Google Sheet directly.
//   - It does not send any customer emails directly.
//
// All of that lives in the lifecycle module.
// =============================================================================

import type { VercelRequest, VercelResponse } from "@vercel/node";
import Stripe from "stripe";
import { translate } from "../lib/stripe-translator.js";
import { SubscriptionLifecycle } from "../lib/subscription-lifecycle.js";
import { SheetsSubscriberStore } from "../lib/subscriber-store.js";
import { SheetsEventLog } from "../lib/event-log.js";
import {
  sendOnboardingEmail,
  sendPaymentFailedEmail,
  sendCancellationConfirmationEmail,
  sendCancellationUndoneEmail,
  sendSubscriptionEndedEmail,
  sendPlanChangeEmail,
  sendDowngradeScheduledEmail,
  sendDowngradeUndoneEmail,
  sendTrialConvertedWelcomeEmail,
  sendTrialEndedWinbackEmail,
  sendAnnualSwitchEmail,
} from "../lib/email.js";
import { notifyAdmin } from "../lib/telegram.js";
import { eventForSession, handleEventDeposit } from "../lib/event-deposit.js";
import { liveDepositDeps } from "../lib/event-deposit-live.js";
import {
  TradingViewAccessClient,
  NoopTradingViewGranter,
  type TradingViewGranter,
} from "../lib/tradingview-access.js";
import {
  TelegramGroupApi,
  NoopTelegramGroupRemover,
  loadGroupsFromEnv,
  loadWhitelistFromEnv,
  isDryRun,
  type TelegramGroupRemover,
} from "../lib/telegram-groups.js";
import {
  NoopCouponManager,
  StripeCouponManager,
  type CouponManager,
} from "../lib/coupon-sync-stripe.js";
import { StripeShortfallRefunder } from "../lib/coupon-shortfall-stripe.js";

// Build the TradingView granter. Needs the logged-in session cookie (two parts)
// as env vars. If either is missing, fall back to a no-op that logs — the
// webhook keeps working and Joseph grants access manually until the cookie is
// set/refreshed.
function buildTradingViewGranter(): TradingViewGranter {
  const sessionId = process.env.TRADINGVIEW_SESSIONID;
  const sessionIdSign = process.env.TRADINGVIEW_SESSIONID_SIGN;
  if (!sessionId || !sessionIdSign) {
    console.warn(
      "TRADINGVIEW_SESSIONID / _SIGN not set — TradingView grants disabled (manual fallback)"
    );
    return new NoopTradingViewGranter();
  }
  return new TradingViewAccessClient({ sessionId, sessionIdSign });
}

// Build the Telegram group remover. Reuses TELEGRAM_BOT_TOKEN — the same bot
// the Python access bot runs on, which is already an admin in every group. If
// the token or the chat IDs are missing, fall back to a no-op: the webhook
// keeps working and scheduler.py's noon sweep remains the only remover.
function buildTelegramGroupRemover(): TelegramGroupRemover {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const groups = loadGroupsFromEnv();
  if (!token || groups.length === 0) {
    console.warn(
      "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_* not set — instant group removal disabled (scheduler.py fallback)"
    );
    return new NoopTelegramGroupRemover();
  }
  // Built once and reused. An empty whitelist is legal but rarely intended:
  // it means nobody at all is protected from an automatic kick, which is the
  // opposite of the fail-safe posture the rest of this feature takes. It is
  // also invisible — a missing env var looks exactly like a deliberate empty
  // one — so say it out loud.
  const whitelist = loadWhitelistFromEnv();
  if (whitelist.size === 0) {
    console.warn(
      "TELEGRAM_KICK_WHITELIST is empty — nobody is protected from instant group removal. It should mirror WHITELIST in the bot repo's config.py."
    );
  }
  return new TelegramGroupApi({
    token,
    groups,
    whitelist,
    dryRun: isDryRun(),
  });
}

// A Stripe client, created on demand (so the env var is read at runtime, not
// import time — important on Vercel). apiVersion is pinned to match the webhook
// endpoint version in the Stripe dashboard, so payload shapes (e.g. invoice.parent.
// subscription_details.subscription) stay in lockstep with the SDK's types.
const stripe = () => new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-08-27.basil",
});

// Tell Vercel NOT to parse the body. Stripe's signature check requires the
// raw, untouched bytes — if Vercel parses it into JSON first, the signature
// would no longer match.
export const config = {
  api: { bodyParser: false },
};

// Read the raw HTTP body into a Buffer. This is the buffer Stripe will check
// the signature against.
async function getRawBody(req: VercelRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

// -----------------------------------------------------------------------------
// Build a lifecycle instance with its three collaborators wired up:
//   - store     → reads/writes the Google Sheet
//   - mailer    → sends customer emails via Resend
//   - notifier  → sends admin pings via Telegram
//
// The mailer and notifier here are plain object literals — they just point at
// the existing functions in lib/email.ts and lib/telegram.ts. In a test, you'd
// pass in fakes instead.
//
// Exported so an operator script can dispatch an action through the SAME wiring
// the webhook uses (scripts/schedule-downgrade.mts) instead of hand-rolling a
// second set of collaborators that would drift.
// -----------------------------------------------------------------------------
export function buildLifecycle(): SubscriptionLifecycle {
  const suppressEmails = process.env.SUPPRESS_CUSTOMER_EMAILS === "true";

  // During a shadow/parallel run alongside Zapier, set SUPPRESS_CUSTOMER_EMAILS=true
  // so subscribers don't receive duplicate emails. Sheet writes and Telegram pings
  // still fire normally — only outbound customer emails are suppressed.
  const noop = async () => {};

  return new SubscriptionLifecycle(
    new SheetsSubscriberStore(),
    suppressEmails
      ? {
          sendOnboarding: noop,
          sendPaymentFailed: noop,
          sendCancellationConfirmation: noop,
          sendCancellationUndone: noop,
          sendSubscriptionEnded: noop,
          sendPlanChange: noop,
          sendDowngradeScheduled: noop,
          sendDowngradeUndone: noop,
          sendTrialConverted: noop,
          sendTrialWinback: noop,
          sendAnnualSwitch: noop,
        }
      : {
          sendOnboarding: sendOnboardingEmail,
          sendPaymentFailed: sendPaymentFailedEmail,
          sendCancellationConfirmation: sendCancellationConfirmationEmail,
          sendCancellationUndone: sendCancellationUndoneEmail,
          sendSubscriptionEnded: sendSubscriptionEndedEmail,
          sendPlanChange: sendPlanChangeEmail,
          sendDowngradeScheduled: sendDowngradeScheduledEmail,
          sendDowngradeUndone: sendDowngradeUndoneEmail,
          sendTrialConverted: sendTrialConvertedWelcomeEmail,
          sendTrialWinback: sendTrialEndedWinbackEmail,
          sendAnnualSwitch: sendAnnualSwitchEmail,
        },
    { notify: notifyAdmin },
    new SheetsEventLog(),
    buildTradingViewGranter(),
    buildTelegramGroupRemover(),
    buildCouponManager()
  );
}

/**
 * Keeps the Pepperstone coupon matched to the plan tier on a plan change.
 *
 * Noop without a Stripe key (the lifecycle then skips the step entirely rather
 * than claiming success). Starts in dry-run: COUPON_SYNC_DRY_RUN must be the
 * literal "false" to write, same fail-safe rule as the Telegram flags.
 *
 * The shortfall refunder (immediate upgrades charged before the coupon swap)
 * has its own flag, COUPON_SHORTFALL_REFUND_DRY_RUN, with the same semantics.
 */
function buildCouponManager(): CouponManager {
  if (!process.env.STRIPE_SECRET_KEY) return new NoopCouponManager();
  const client = stripe();
  return new StripeCouponManager(client, undefined, new StripeShortfallRefunder(client));
}

// =============================================================================
// The actual webhook handler — Vercel calls this on every POST.
// =============================================================================
export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  // Only POST requests are valid webhooks. Anything else gets 405.
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Stripe must include this header on every legitimate webhook.
  const sig = req.headers["stripe-signature"];
  if (!sig) {
    res.status(400).json({ error: "Missing stripe-signature header" });
    return;
  }

  // ---------------------------------------------------------------------------
  // STEP 1 — verify the signature.
  // If this throws, the request did not come from Stripe (or our secret is
  // wrong). Either way: reject with 400, do not process.
  // ---------------------------------------------------------------------------
  const stripeClient = stripe();
  let event: Stripe.Event;
  try {
    const rawBody = await getRawBody(req);
    event = stripeClient.webhooks.constructEvent(
      rawBody,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET!
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Signature verification failed:", message);
    res.status(400).json({ error: "Invalid signature" });
    return;
  }

  console.log(`Stripe event: ${event.type} | ${event.id}`);

  // ---------------------------------------------------------------------------
  // STEP 2 — translate the event into 0..N "notes" (SubscriberActions).
  // STEP 3 — feed each note to the lifecycle, which runs the rule.
  //
  // If anything in here throws, we ping Joseph on Telegram with the error and
  // return 500. Stripe will retry the event automatically on 5xx.
  // ---------------------------------------------------------------------------
  try {
    // Event seat deposits (one-off payment links, lib/event-deposit.ts) are not
    // subscriptions: they get their own registrations sheet and email.
    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const session = event.data.object as Stripe.Checkout.Session;
      const eventConfig = eventForSession(session);
      if (eventConfig) {
        const outcome = await handleEventDeposit(session, eventConfig, liveDepositDeps);
        console.log(`Event deposit ${eventConfig.key}: ${outcome} | ${session.id}`);
        res.status(200).json({ received: true });
        return;
      }
    }

    const actions = await translate(event, stripeClient);
    if (actions.length === 0) {
      console.log(`No actions for event type: ${event.type}`);
    }
    const lifecycle = buildLifecycle();
    for (const action of actions) {
      await lifecycle.apply(action);
    }
    res.status(200).json({ received: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error handling ${event.type}:`, message);

    // Best-effort admin notification. If even the Telegram ping fails, we
    // only log it — we don't want one failure to mask another.
    await notifyAdmin(
      `<b>Webhook Error</b>\nEvent: ${event.type}\nID: ${event.id}\nError: ${message}`
    ).catch((telegramErr) =>
      console.error("Failed to send Telegram error alert:", telegramErr)
    );

    res.status(500).json({ error: "Internal handler error" });
  }
}
