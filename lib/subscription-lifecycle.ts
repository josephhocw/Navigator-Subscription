// =============================================================================
// SUBSCRIPTION LIFECYCLE
// =============================================================================
// This is the heart of the subscription system. Every rule about what happens
// to a subscriber — when they sign up, when they renew, when they cancel —
// lives in this file.
//
// How to read this file:
//   - Skip to the `apply()` method. It dispatches to a handler per action kind.
//   - Each handler is one section below. They read top-to-bottom.
//
// What this file does NOT do:
//   - It does not know anything about Stripe. It only knows about
//     SubscriberAction values (plain JS objects from the translator).
//   - It does not talk to the sheet directly — that goes through `store`.
//   - It does not send emails or Telegram messages directly — that goes
//     through `mailer` and `notifier`.
//
// Why is everything passed in via the constructor?
//   So tests can swap in fakes. A test creates a lifecycle with an in-memory
//   store, a recording mailer, and a recording notifier, calls `apply()` with
//   a hand-crafted action, and checks what happened.
// =============================================================================

import type { SubscriberAction } from "./stripe-translator.js";
// Telegram pings are sent with parse_mode HTML, so any value that came from a
// hand-typed sheet cell or an upstream error message has to be escaped or it
// can break the whole message — and a broken ping is a silently lost alert.
import { escapeHtml } from "./html-escape.js";
import type {
  Subscriber,
  SubscriberStore,
  SubscriberPatch,
} from "./subscriber-store.js";
import {
  type OnboardingEmailData,
  type PaymentFailedEmailData,
  type CancellationEmailData,
  type PlanChangeEmailData,
  type DowngradeScheduledEmailData,
  type CancellationUndoneEmailData,
  type DowngradeUndoneEmailData,
  type SubscriptionEndedEmailData,
  type TrialConvertedEmailData,
  type TrialEndedWinbackEmailData,
  type AnnualSwitchEmailData,
} from "./email.js";
import { getPlanDisplayName, classifyPlanChange, parsePlanType } from "./plans.js";
import { formatDisplayDateSGT } from "./format-date.js";
import type { EventLog } from "./event-log.js";
import type { TradingViewGranter } from "./tradingview-access.js";
import {
  NoopCouponManager,
  type CouponManager,
  type CouponSyncResult,
} from "./coupon-sync-stripe.js";
import type { ShortfallOutcome } from "./coupon-shortfall-stripe.js";
import {
  NoopTelegramGroupRemover,
  type TelegramGroupRemover,
  type RemovalResult,
} from "./telegram-groups.js";

// -----------------------------------------------------------------------------
// Collaborator interfaces.
//
// The lifecycle takes these three things as constructor arguments. In
// production they're satisfied by real Resend / Telegram calls. In tests they
// can be satisfied by simple object literals that record calls.
// -----------------------------------------------------------------------------

/** Sends customer-facing emails. */
export interface Mailer {
  sendOnboarding(data: OnboardingEmailData): Promise<void>;
  sendPaymentFailed(data: PaymentFailedEmailData): Promise<void>;
  sendCancellationConfirmation(data: CancellationEmailData): Promise<void>;
  sendCancellationUndone(data: CancellationUndoneEmailData): Promise<void>;
  sendSubscriptionEnded(data: SubscriptionEndedEmailData): Promise<void>;
  sendPlanChange(data: PlanChangeEmailData): Promise<void>;
  sendDowngradeScheduled(data: DowngradeScheduledEmailData): Promise<void>;
  sendDowngradeUndone(data: DowngradeUndoneEmailData): Promise<void>;
  // A free trial converted to paid — reveals the channel + signal groups.
  sendTrialConverted(data: TrialConvertedEmailData): Promise<void>;
  // A free trial ended without converting — win-back note.
  sendTrialWinback(data: TrialEndedWinbackEmailData): Promise<void>;
  // Same plan, quarterly -> yearly switch — confirms the new expiry/price.
  sendAnnualSwitch(data: AnnualSwitchEmailData): Promise<void>;
}

/** Pings Joseph on Telegram (HTML-formatted messages). */
export interface AdminNotifier {
  notify(message: string): Promise<void>;
}

/**
 * Is `row` the same sheet row as `target`?
 *
 * Identity is the row number — the one thing that is unique per row. The Stripe
 * subscription ID is only a fallback for when the row number is unusable, and
 * it is only trusted when non-blank: a BLANK ID is the marker for a comp row,
 * so matching on blank would collapse every comp in the sheet into one.
 */

/**
 * One plain-text line describing what a group removal actually did.
 *
 * Shared by the console line and the Status Log row on purpose: the whole point
 * of both is that they agree, so that grepping Vercel's logs and reading the
 * sheet tell the same story about the same removal. Plain text, no HTML — this
 * never goes into a ping.
 */
function summariseRemoval(result: RemovalResult): string {
  const parts: string[] = [];
  if (result.reason) parts.push(`skipped — ${result.reason}`);
  parts.push(`removed: ${result.removed.length ? result.removed.join(", ") : "none"}`);
  if (result.skipped.length) parts.push(`not a member: ${result.skipped.join(", ")}`);
  if (result.failures.length) parts.push(`failures: ${result.failures.join(" | ")}`);
  if (result.identityMismatches?.length) {
    parts.push(`identity mismatch: ${result.identityMismatches.join(" | ")}`);
  }
  return parts.join("; ");
}

/** What the coupon-shortfall refund needs from the plan-change handler. */
interface ShortfallContext {
  /** The Stripe event's created time; absent = don't refund (operator scripts). */
  eventCreated: Date | undefined;
  /** The primary row — the payer, who gets the refund and the Status Log row. */
  subscriber: Subscriber;
  previousPlan: string;
}

function isSameSubscriberRow(row: Subscriber, target: Subscriber): boolean {
  if (Number.isInteger(target.rowIndex) && target.rowIndex > 0) {
    return row.rowIndex === target.rowIndex;
  }
  const id = target.stripeSubscriptionId?.trim();
  return id !== undefined && id !== "" && row.stripeSubscriptionId?.trim() === id;
}

// =============================================================================
// The lifecycle class itself.
// =============================================================================
export class SubscriptionLifecycle {
  constructor(
    private readonly store: SubscriberStore,     // reads/writes the sheet
    private readonly mailer: Mailer,             // sends customer emails
    private readonly notifier: AdminNotifier,    // pings Joseph on Telegram
    private readonly eventLog: EventLog,         // appends to the Status Log tab
    private readonly tradingview: TradingViewGranter, // grants/removes TV script access
    // Removes cancelled subscribers from the Telegram groups. Optional and
    // defaulted so existing call sites (and tests) keep compiling; production
    // injects the real one from api/stripe-webhook.ts.
    private readonly telegramGroups: TelegramGroupRemover = new NoopTelegramGroupRemover(),
    // Keeps the Pepperstone coupon matched to the plan tier across the
    // single <-> combo/all boundary. Optional + defaulted like the remover, so
    // existing call sites and tests keep compiling.
    private readonly coupons: CouponManager = new NoopCouponManager()
  ) {}

  // ---------------------------------------------------------------------------
  // Coupon side-effect builder.
  //
  // Returns 0 or 1 promises so it spreads into runSideEffects([...]), and never
  // rejects — a coupon correction failing must not fail the webhook, and it
  // reports its own outcome with more detail than the generic alert.
  //
  // Only ever SWAPS an existing discount. It never grants one: eligibility (new
  // 2026 prices, Pepperstone account in col S) stays Joseph's decision.
  // ---------------------------------------------------------------------------
  //
  // `shortfall` is passed ONLY on the immediate plan-change path (upgrade /
  // switch): the portal charges the proration invoice before the swap lands,
  // so after a live swap the coupon manager refunds what the new coupon would
  // have taken off (see lib/coupon-shortfall.ts). Without an event time (an
  // operator script building the action by hand) no refund is asked for.
  // ---------------------------------------------------------------------------
  private syncCoupon(
    subscriptionId: string,
    newPlanType: string,
    shortfall?: ShortfallContext
  ): Promise<unknown>[] {
    if (this.coupons.configured === false) return [];
    return [this.applyCouponSync(subscriptionId, newPlanType, shortfall)];
  }

  private async applyCouponSync(
    subscriptionId: string,
    newPlanType: string,
    shortfall?: ShortfallContext
  ): Promise<void> {
    let result: CouponSyncResult;
    try {
      result = await this.coupons.sync(
        subscriptionId,
        newPlanType,
        shortfall?.eventCreated
          ? { refundShortfall: { eventCreated: shortfall.eventCreated } }
          : undefined
      );
    } catch (err) {
      const detail = escapeHtml(err instanceof Error ? err.message : String(err));
      await this.pingTv(
        [
          `<b>❌ Coupon sync FAILED</b>`,
          `${escapeHtml(subscriptionId)} → ${escapeHtml(newPlanType)}`,
          detail,
          `<i>Check the coupon by hand — the plan may now carry the wrong discount.</i>`,
        ].join("\n")
      );
      return;
    }

    // Quiet when there was nothing to do. A ping per no-op would train Joseph
    // to ignore the ones that matter.
    if (!result.applied && !result.destroyed && result.blockers.length === 0) {
      const noise = /already correct|no coupon attached|already match/.test(result.summary);
      if (noise) {
        console.log(`COUPON_SYNC ${subscriptionId}: ${result.summary}`);
        return;
      }
    }

    const header = result.destroyed
      ? `<b>🚨 Coupon sync — DISCOUNT LOST, fix by hand</b>`
      : result.applied
        ? `<b>🏷️ Coupons updated</b>`
        : `<b>🏷️ Coupon sync — no change</b>`;

    const lines = [
      header,
      `${escapeHtml(subscriptionId)} → ${escapeHtml(newPlanType)}`,
      escapeHtml(result.summary),
    ];
    if (result.dryRun && !result.applied) {
      lines.push(`<i>COUPON_SYNC_DRY_RUN is on — set it to false to apply.</i>`);
    }
    for (const blocker of result.blockers) {
      lines.push(`<b>⚠️</b> ${escapeHtml(blocker)}`);
    }

    console.log(`COUPON_SYNC ${subscriptionId} (${result.route}): ${result.summary}`);
    await this.pingTv(lines.join("\n"));

    if (result.shortfall && shortfall) {
      await this.reportCouponShortfall(result.shortfall, shortfall, newPlanType);
    }
  }

  // ---------------------------------------------------------------------------
  // Coupon shortfall refund — report what the coupon manager did.
  //
  // Quiet (console only) when nothing was owed or our credit note already
  // exists (a redelivered event — duplicates log nothing, as everywhere else).
  // Otherwise one Status Log row (COUPON_SHORTFALL_REFUND, Detail prefixed
  // `dry run — ` in dry-run, like TELEGRAM_REMOVED) and one ping. Never throws.
  // ---------------------------------------------------------------------------
  private async reportCouponShortfall(
    outcome: ShortfallOutcome,
    ctx: ShortfallContext,
    newPlanType: string
  ): Promise<void> {
    const { subscriber, previousPlan } = ctx;
    const money = (cents: number | undefined) =>
      cents === undefined ? "the shortfall" : `$${(cents / 100).toFixed(2)} SGD`;

    if (outcome.kind === "none") {
      console.log(`COUPON_SHORTFALL_REFUND ${subscriber.email}: none — ${outcome.reason}`);
      return;
    }
    if (outcome.kind === "already_refunded") {
      console.log(
        `COUPON_SHORTFALL_REFUND ${subscriber.email}: already refunded on ${outcome.invoiceId} (${outcome.creditNoteId})`
      );
      return;
    }

    const who = [
      `<b>Name:</b> ${escapeHtml(subscriber.customerName)}`,
      `<b>Email:</b> ${escapeHtml(subscriber.email)}`,
      `<b>Plan:</b> ${escapeHtml(previousPlan)} → ${escapeHtml(newPlanType)}`,
    ];
    let detail: string;
    let lines: string[];

    if (outcome.kind === "refunded") {
      detail = `refunded ${money(outcome.amountCents)} on ${outcome.invoiceId} (credit note ${outcome.creditNoteId}); ${outcome.detail}`;
      lines = [
        `<b>✅ Coupon shortfall refunded</b>`,
        ...who,
        `<b>Refunded:</b> ${money(outcome.amountCents)} to the card`,
        `<b>Invoice:</b> ${escapeHtml(outcome.invoiceId)} (credit note ${escapeHtml(outcome.creditNoteId)})`,
        escapeHtml(outcome.detail),
      ];
    } else if (outcome.kind === "dry_run") {
      detail = `dry run — would refund ${money(outcome.amountCents)} on ${outcome.invoiceId}; ${outcome.detail}`;
      lines = [
        `<b>💸 Coupon shortfall — dry run</b>`,
        ...who,
        `<b>Would refund:</b> ${money(outcome.amountCents)} on ${escapeHtml(outcome.invoiceId)}`,
        escapeHtml(outcome.detail),
        `<i>COUPON_SHORTFALL_REFUND_DRY_RUN is on — set it to false to refund automatically. Until then refund it by hand: Stripe → Invoices → ${escapeHtml(outcome.invoiceId)} → Create credit note → ${money(outcome.amountCents)} → refund to the card.</i>`,
      ];
    } else {
      // needs_human / failed — the subscriber is still out of pocket.
      const why = outcome.kind === "failed" ? `Stripe error: ${outcome.error}` : outcome.reason;
      const owed = outcome.amountCents;
      detail =
        `NOT refunded — ${why}` +
        (outcome.invoiceId ? ` (invoice ${outcome.invoiceId})` : "") +
        (owed !== undefined ? `; owed ${money(owed)}` : "");
      const invoice = outcome.invoiceId
        ? escapeHtml(outcome.invoiceId)
        : "the upgrade invoice (billing reason: subscription update)";
      const amount =
        owed !== undefined
          ? money(owed)
          : "new coupon × (new-plan line ÷ full plan price) − any discount already on that line";
      lines = [
        `<b>🚨 Coupon shortfall — refund NOT issued, do it by hand</b>`,
        ...who,
        escapeHtml(why),
        ...(owed !== undefined ? [`<b>Owed:</b> ${money(owed)}`] : []),
        `<i>The upgrade was charged without the new Pepperstone discount. Fix: Stripe → Invoices → ${invoice} → Create credit note → custom amount ${amount} → refund to the card. Check it hasn't been refunded already.</i>`,
      ];
    }

    console.log(`COUPON_SHORTFALL_REFUND ${subscriber.email} — ${detail}`);
    // Derived data — a failed append must never fail the webhook.
    await this.eventLog
      .record({
        email: subscriber.email,
        stripeSubscriptionId: subscriber.stripeSubscriptionId,
        action: "COUPON_SHORTFALL_REFUND",
        plan: newPlanType,
        previousPlan,
        coupon: true,
        detail,
      })
      .catch(() => {});
    await this.pingTv(lines.join("\n"));
  }

  // ---------------------------------------------------------------------------
  // TradingView side-effect builders.
  //
  // These return an array of 0 or 1 promises so they can be spread straight
  // into a runSideEffects([...]) call, alongside the email and Telegram tasks.
  // Each one drives the grant/remove AND fires its own confirmation ping on
  // success (✅ granted / 🗑️ removed), a clear alert on failure (❌ … FAILED),
  // or a manual-fallback nudge when TradingView isn't configured. The wrapper
  // never rejects — access failure must never fail the webhook, and it reports
  // the failure itself, so runSideEffects' generic alert isn't needed on top.
  // A subscriber with no TradingView username on file is skipped (nothing to do;
  // the accompanying event ping already flags the missing name).
  // ---------------------------------------------------------------------------
  private tvGrant(
    username: string | undefined,
    planType: string
  ): Promise<unknown>[] {
    // No expiration: a permanent grant, removed only on cancellation or a plan
    // change — mirroring the Telegram bot, which bars CANCELLED and
    // TRIAL_CANCELLED (access.py BARRED_STATUSES) and nothing else.
    const u = username?.trim();
    return u ? [this.applyTvAccess("grant", u, planType)] : [];
  }

  private tvRemove(
    username: string | undefined,
    planType: string
  ): Promise<unknown>[] {
    const u = username?.trim();
    return u ? [this.applyTvAccess("remove", u, planType)] : [];
  }

  // Run one grant/remove and ping the result. Resolves even on failure.
  private async applyTvAccess(
    op: "grant" | "remove",
    username: string,
    planType: string
  ): Promise<void> {
    // Both halves originate in hand-typed sheet cells (col C, col F), so both
    // are escaped — see escapeHtml. The <b>/<i> markup below is ours and is
    // deliberately NOT escaped.
    const planLabel = escapeHtml(`${getPlanDisplayName(planType)} (${planType})`);
    const handle = escapeHtml(username);

    // Not configured → the granter is a no-op, so don't claim success. Tell
    // Joseph to do it by hand until the session cookie is set.
    if (this.tradingview.configured === false) {
      const verb = op === "grant" ? "grant" : "remove";
      await this.pingTv(
        [
          `<b>⚠️ TradingView not configured — ${verb} manually</b>`,
          `@${handle} → ${planLabel}`,
          `<i>Set TRADINGVIEW_SESSIONID / _SIGN to make this automatic.</i>`,
        ].join("\n")
      );
      return;
    }

    try {
      if (op === "grant") {
        await this.tradingview.grantForPlan(username, planType);
        await this.pingTv(
          [`<b>✅ TradingView access granted</b>`, `@${handle} → ${planLabel}`].join("\n")
        );
      } else {
        await this.tradingview.removeForPlan(username, planType);
        await this.pingTv(
          [`<b>🗑️ TradingView access removed</b>`, `@${handle} → ${planLabel}`].join("\n")
        );
      }
    } catch (err) {
      const detail = escapeHtml(err instanceof Error ? err.message : String(err));
      await this.pingTv(
        [
          `<b>❌ TradingView ${op} FAILED</b>`,
          `@${handle} → ${planLabel}`,
          detail,
          `<i>Do it by hand; if it's an auth error, refresh TRADINGVIEW_SESSIONID / _SIGN.</i>`,
        ].join("\n")
      );
      // Swallowed on purpose — reported above with a clearer message than the
      // generic runSideEffects alert, and access failure never fails the webhook.
    }
  }

  // A notify that never throws — a dead Telegram must not turn a successful
  // grant into a webhook failure.
  private async pingTv(message: string): Promise<void> {
    try {
      await this.notifier.notify(message);
    } catch (err) {
      console.error("TradingView confirmation ping failed:", err);
    }
  }

  // ---------------------------------------------------------------------------
  // Telegram group removal — the counterpart to tvRemove. Returns an array of
  // 0 or 1 promises so it spreads into runSideEffects([...]).
  //
  // Fires only on ENDED: a subscriber whose cancellation is merely SCHEDULED has
  // paid through their period end and keeps group access until it arrives.
  //
  // Never rejects. Group removal failing must not fail the webhook. Note that
  // scheduler.py's noon sweep is only a PARTIAL safety net: it removes rows
  // whose status is barred — CANCELLED and TRIAL_CANCELLED (access.py
  // BARRED_STATUSES) — so it catches a full cancellation this missed but never a
  // partial one (a second subscription still live, one market's group lost).
  // Failures on those need a human, which is why they are pinged.
  // ---------------------------------------------------------------------------
  private telegramRemove(subscriber: Subscriber): Promise<unknown>[] {
    if (this.telegramGroups.configured === false) return [];
    return [this.applyTelegramRemoval(subscriber)];
  }

  // Plan-change counterpart to telegramRemove: the subscription is still live,
  // so the subject row is kept (with its plan forced to the new value) and the
  // removal targets only the groups the NEW plan doesn't cover. Rides the same
  // TELEGRAM_KICK_DRY_RUN flag and produces the same log/ping trail.
  private telegramRemoveAfterPlanChange(
    subscriber: Subscriber,
    newPlanType: string,
    oldPlanType: string
  ): Promise<unknown>[] {
    if (this.telegramGroups.configured === false) return [];
    // Superset skip: entitlement is a UNION across rows, so when the NEW plan's
    // markets cover every market of the OLD one, this row cannot cost anyone a
    // group — skip the pass entirely. Without this, every upgrade fires a full
    // removal that pings "removed: (nothing)" — or worse, a false "no User ID
    // on file / remove by hand" short-circuit for an upgrader with a blank
    // col P/D. A drifted OLD plan (category "unknown") never skips: the
    // removal path's unrecognised-plan fail-safe is the right handler for it.
    const oldInfo = parsePlanType(oldPlanType ?? "");
    if (oldInfo.category !== "unknown") {
      const oldMarkets = oldInfo.markets.filter(Boolean);
      const newMarkets = new Set(parsePlanType(newPlanType).markets.filter(Boolean));
      if (oldMarkets.every((m) => newMarkets.has(m))) return [];
    }
    return [this.applyTelegramRemoval(subscriber, { newPlanOverride: newPlanType })];
  }

  private async applyTelegramRemoval(
    subscriber: Subscriber,
    opts?: { newPlanOverride?: string }
  ): Promise<void> {
    // Col D is hand-typed, so it is escaped before it goes anywhere near an
    // HTML-parsed ping — see escapeHtml.
    const handle = subscriber.telegramUsername
      ? `@${escapeHtml(subscriber.telegramUsername)}`
      : "(not in sheet)";

    try {
      const all = await this.store.listAll();
      // ENDED: drop the subscriber's OWN row before computing entitlements — on a
      // stale read it still says ACTIVE and would re-grant exactly the markets
      // being removed. PLAN CHANGE: keep the row but force its plan to the NEW
      // value for the same reason in mirror image — a stale read showing the OLD
      // plan would also re-grant what's being removed. Both make the outcome
      // independent of Sheets read-after-write timing.
      // Linked seats share the subject's subscription ID: they are being
      // removed in the same pass, so they are withheld/overridden alongside it.
      const subId = subscriber.stripeSubscriptionId?.trim();
      const sameSubscription = (row: Subscriber): boolean =>
        isSameSubscriberRow(row, subscriber) ||
        (!!subId && row.stripeSubscriptionId?.trim() === subId);
      const override = opts?.newPlanOverride;
      const others =
        override !== undefined
          ? all.map((row) =>
              sameSubscription(row) ? { ...row, currentPlan: override } : row
            )
          : all.filter((row) => !sameSubscription(row));
      const result = await this.telegramGroups.removeFromGroups({
        telegramUserId: subscriber.telegramUserId,
        telegramUsername: subscriber.telegramUsername,
        allSubscribers: others,
      });

      // ---------------------------------------------------------------------
      // Leave a durable record BEFORE any of the pings below.
      //
      // The admin ping used to be the only trace a removal ever happened. A
      // Telegram outage, a wrong ADMIN_CHAT_ID or an HTML parse error and the
      // removal is invisible everywhere, Vercel's logs included — which is not
      // good enough for a feature whose governing rule is "never remove someone
      // who shouldn't be removed". So: one console line (immediate,
      // unconditional) plus a Status Log row, written for every outcome the
      // remover actually produced, short-circuits included. `telegramRemove`
      // already skips this whole method when the remover isn't configured.
      // ---------------------------------------------------------------------
      const outcome = summariseRemoval(result);
      const detail = `${result.dryRun ? "dry run — " : ""}${outcome}`;
      console.log(`TELEGRAM_REMOVED ${subscriber.email} — ${detail}`);
      // The log is derived data — a failed append must never fail the webhook,
      // same contract as comp-expiry.ts.
      await this.eventLog
        .record({
          email: subscriber.email,
          stripeSubscriptionId: subscriber.stripeSubscriptionId,
          action: "TELEGRAM_REMOVED",
          // On a plan change, log the plan the person is moving TO — the one
          // the removal was computed against — not the stale sheet value.
          plan: opts?.newPlanOverride ?? subscriber.currentPlan,
          price: subscriber.subscriptionPrice,
          coupon: subscriber.couponDiscount,
          detail,
        })
        .catch(() => {});

      if (result.reason === "whitelisted") {
        await this.pingTv(
          [`<b>🛡️ Telegram groups skipped — whitelisted</b>`, handle].join("\n")
        );
        return;
      }
      if (result.reason === "unrecognised-plan") {
        await this.pingTv(
          [
            `<b>⚠️ Telegram groups skipped — unrecognised plan</b>`,
            handle,
            `<i>A live row for this person has a plan string we don't recognise, so we can't tell what they still have access to. Nothing was removed — fix col F, or remove them by hand.</i>`,
          ].join("\n")
        );
        return;
      }
      if (result.reason === "no-user-id") {
        await this.pingTv(
          [
            `<b>⚠️ Telegram groups — no User ID on file</b>`,
            handle,
            `<i>Col P is blank, so there's nobody to remove. If they are in the groups, remove them by hand.</i>`,
          ].join("\n")
        );
        return;
      }
      if (result.reason === "no-username") {
        await this.pingTv(
          [
            `<b>⚠️ Telegram groups skipped — no username</b>`,
            `<b>Email:</b> ${escapeHtml(subscriber.email)}`,
            `<i>Col D is blank, so we can't work out which groups this person is still entitled to. Nothing was removed. Fill col D, or remove them by hand — scheduler.py's noon sweep will still catch them if this was a full cancellation, but NOT if another subscription of theirs is still live.</i>`,
          ].join("\n")
        );
        return;
      }

      const prefix = result.dryRun
        ? `<b>🧪 DRY RUN — Telegram groups</b>`
        : `<b>🗑️ Telegram groups removed</b>`;
      const verb = result.dryRun ? "would remove from" : "removed from";
      const lines = [
        prefix,
        handle,
        `<b>${verb}:</b> ${result.removed.length ? result.removed.join(", ") : "(nothing)"}`,
      ];
      // Directly under the removal line, because this is the case most likely
      // to have taken out an innocent bystander: col P's User ID belongs to a
      // different Telegram account than col D names. Nothing was removed from
      // those groups — but the row itself is suspect and needs a human eye.
      if (result.identityMismatches?.length) {
        lines.push(
          `<b>⚠️ SKIPPED — identity mismatch:</b> ${escapeHtml(result.identityMismatches.join(" | "))}`,
          `<i>Col P may be pointing at the wrong person. Check the row before removing anyone by hand.</i>`
        );
      }
      if (result.skipped.length) lines.push(`<b>Not a member of:</b> ${result.skipped.join(", ")}`);
      if (result.failures.length)
        lines.push(`<b>❌ Failed:</b> ${escapeHtml(result.failures.join(" | "))}`);
      // Its own line, not folded in with the failures above: these people were
      // removed AND left banned, so they can't rejoin and no sweep will ever
      // fix it. Only a human can.
      if (result.outstandingBans?.length) {
        lines.push(
          `<b>🚨 STILL BANNED — unban by hand:</b> ${result.outstandingBans.join(", ")} (user ID ${escapeHtml(subscriber.telegramUserId)})`
        );
      }
      // Dry-run only, and counts only. A quiet trailing line so the loaded
      // config can be eyeballed once during validation — a missing whitelist
      // reads as "0 whitelisted" here rather than silently protecting nobody.
      if (result.configSummary) {
        lines.push(`<i>Config: ${escapeHtml(result.configSummary)}</i>`);
      }
      await this.pingTv(lines.join("\n"));
    } catch (err) {
      const detail = escapeHtml(err instanceof Error ? err.message : String(err));
      await this.pingTv(
        [
          `<b>❌ Telegram group removal FAILED</b>`,
          handle,
          detail,
          `<i>Remove them by hand, or leave it — scheduler.py sweeps at 12:00 PM SGT.</i>`,
        ].join("\n")
      );
      // Swallowed on purpose: reported above, and group removal must never fail
      // the webhook. Same contract as applyTvAccess.
    }
  }

  /**
   * The single entry point. Hand it a SubscriberAction and it runs the
   * matching rule.
   *
   * Anywhere in the codebase that needs to trigger subscriber-side effects
   * should go through here.
   */
  async apply(action: SubscriberAction): Promise<void> {
    switch (action.kind) {
      case "STARTED":
        return this.handleStarted(action);
      case "RENEWED":
        return this.handleRenewed(action);
      case "PLAN_CHANGED":
        return this.handlePlanChanged(action);
      case "CANCELLATION_SCHEDULED":
        return this.handleCancellationScheduled(action);
      case "CANCELLATION_UNDONE":
        return this.handleCancellationUndone(action);
      case "CANCELLATION_REASON_RECEIVED":
        return this.handleCancellationReasonReceived(action);
      case "TRIAL_CONVERTED":
        return this.handleTrialConverted(action);
      case "TRIAL_CONVERSION_PENDING":
        return this.handleTrialConversionPending(action);
      case "ENDED":
        return this.handleEnded(action);
      case "PAYMENT_FAILED":
        return this.handlePaymentFailed(action);
      case "DOWNGRADE_SCHEDULED":
        return this.handleDowngradeScheduled(action);
      case "DOWNGRADE_UNDONE":
        return this.handleDowngradeUndone(action);
      case "COUPON_CHANGED":
        return this.handleCouponChanged(action);
    }
  }

  // ===========================================================================
  // STARTED — a checkout just completed.
  //
  // Could be a brand-new subscriber, or someone who's subscribed before
  // (e.g. cancelled and came back). We decide which by checking their email.
  // ===========================================================================
  private async handleStarted(
    action: Extract<SubscriberAction, { kind: "STARTED" }>
  ): Promise<void> {
    // Duplicate-delivery guard. Stripe retries events (timeouts, 5xx, dropped
    // connections), and without this a retry would find the row we just wrote
    // by email and take the REACTIVATION path — bumping the count to 2 and
    // sending a second onboarding email to a brand-new subscriber. A real
    // reactivation always arrives with a brand-new subscription ID, so it
    // passes this guard untouched.
    const alreadyRecorded = await this.store.findBySubscriptionId(
      action.stripeSubscriptionId
    );
    if (alreadyRecorded) {
      console.log(
        `STARTED ${action.email}: subscription ${action.stripeSubscriptionId} already in sheet — duplicate delivery, skipping`
      );
      return;
    }

    // Email is the only safe deduplication key — it's verified by Stripe.
    // Usernames are user-typed and could collide with a different person.
    const existing = action.email
      ? await this.store.findByEmail(action.email)
      : null;
    const isReactivation = !!existing;

    // If email lookup missed, check usernames — but don't auto-merge.
    // A username collision with a different person would silently corrupt data,
    // so we treat this checkout as new and flag it for Joseph to review.
    let possibleReturning: Subscriber | null = null;
    if (!existing) {
      if (action.tradingViewUsername) {
        possibleReturning = await this.store.findByTradingViewUsername(action.tradingViewUsername);
      }
      if (!possibleReturning && action.telegramUsername) {
        possibleReturning = await this.store.findByTelegramUsername(action.telegramUsername);
      }
    }

    const planName = getPlanDisplayName(action.currentPlan);
    const expiryDisplay = formatDisplayDateSGT(action.periodEnd);

    // Is the TradingView username real? Checked against TradingView's public
    // username lookup BEFORE the welcome email goes out, so a wrong (or
    // missing) username turns the email's "attach the Navigator" step into a
    // "contact Joseph to fix your username" note instead of promising access
    // that can never arrive. Fail open: if the check itself errors, or the
    // granter can't check (Noop), send the normal email — the grant's own
    // failure ping still covers Joseph.
    const tvUsername = action.tradingViewUsername?.trim() ?? "";
    let tvUsernameInvalid = false;
    if (!tvUsername) {
      tvUsernameInvalid = true;
    } else if (this.tradingview.validateUsername) {
      try {
        tvUsernameInvalid =
          (await this.tradingview.validateUsername(tvUsername)) === null;
      } catch (err) {
        console.error(
          `STARTED ${action.email}: TradingView username check failed — assuming valid:`,
          err
        );
      }
    }

    // Partner attribution (col Q). First-touch wins: a returning subscriber who
    // already has a referral source keeps it — an existing contact is ours, per
    // the collaboration terms. Only an empty cell gets filled.
    const refToRecord =
      action.referralSource && !(existing?.referralSource)
        ? action.referralSource
        : null;

    // Trial vs paid decides the status written to col E (and, on a fresh
    // sign-up, the Latest Action): a trialist owes nothing yet, so the sheet
    // must not read the same as someone who has paid. Declared before both
    // write paths because both need it, and the admin ping below reads it too.
    const isTrial = action.isTrial === true;

    if (existing) {
      // -------- Reactivation path: update the existing row. ----------------
      // If they switched plan compared to last time, preserve the old plan.
      const previousPlan =
        existing.currentPlan && existing.currentPlan !== action.currentPlan
          ? existing.currentPlan
          : existing.previousPlan;

      const patch: SubscriberPatch = {
        customerName: action.name,
        tradingViewUsername: action.tradingViewUsername,
        telegramUsername: action.telegramUsername,
        currentPlan: action.currentPlan,
        subscriptionPrice: action.subscriptionPrice,
        couponCode: action.couponCode ?? "",
        previousPlan,
        subscriptionStart: action.periodStart,
        subscriptionExpiry: action.periodEnd,
        status: isTrial ? "TRIAL_ACTIVE" : "ACTIVE",
        // Still a reactivation whichever it is — only the status differs.
        latestAction: "REACTIVATED",
        subscriptionCount: existing.subscriptionCount + 1,
        failedPaymentCount: 0,
        stripeSubscriptionId: action.stripeSubscriptionId,
      };
      if (refToRecord) patch.referralSource = refToRecord;
      // Freshest phone wins — only skip the write when checkout gave us nothing.
      if (action.phone) patch.mobileNumber = action.phone;
      await this.store.applyUpdate(existing, patch);
    } else {
      // -------- New-subscriber path: append a fresh row. -------------------
      await this.store.appendNew({
        email: action.email,
        customerName: action.name,
        tradingViewUsername: action.tradingViewUsername,
        telegramUsername: action.telegramUsername,
        currentPlan: action.currentPlan,
        subscriptionPrice: action.subscriptionPrice,
        couponCode: action.couponCode,
        periodStart: action.periodStart,
        periodEnd: action.periodEnd,
        stripeSubscriptionId: action.stripeSubscriptionId,
        referralSource: action.referralSource ?? "",
        mobileNumber: action.phone ?? "",
        status: isTrial ? "TRIAL_ACTIVE" : "ACTIVE",
        latestAction: isTrial ? "START_TRIAL" : "NEW_SUBSCRIPTION",
      });
    }

    // Build the admin Telegram ping.
    const referralLine = action.referralSource
      ? `<b>Referred by:</b> ${action.referralSource}`
      : null;
    // Trial vs paid has to be readable at a glance — a trialist owes nothing
    // yet and needs chasing before their first charge, a payer doesn't. Both
    // the header and an explicit Type line say which, so neither reading the
    // emoji nor reading the body alone can mislead. On a trial, periodEnd (and
    // so expiryDisplay) is the trial end — the date the card gets charged.
    // (isTrial itself is declared above — the sheet write needs it first.)
    const typeLine = isTrial
      ? `<b>Type:</b> 🧪 Free trial — first charge ${expiryDisplay}`
      : `<b>Type:</b> 💳 Paid`;
    const newHeader = isTrial
      ? `<b>🧪 New Trial Subscriber</b>`
      : `<b>🎉 New Paid Subscriber!</b>`;
    let adminMessage: string;
    if (isReactivation) {
      adminMessage = [
        isTrial
          ? `<b>🥳 Returning Subscriber (trial)</b>`
          : `<b>🥳 Returning Subscriber</b>`,
        ``,
        typeLine,
        `<b>Name:</b> ${action.name}`,
        `<b>Email:</b> ${action.email}`,
        `<b>Plan:</b> ${planName} (${action.currentPlan})`,
        `<b>TradingView:</b> ${action.tradingViewUsername || "(not provided)"}`,
        `<b>Telegram:</b> ${action.telegramUsername ? `@${action.telegramUsername}` : "(not provided)"}`,
        `<b>Mobile:</b> ${action.phone || "(not provided)"}`,
        `<b>Expires:</b> ${expiryDisplay}`,
        action.couponCode ? `<b>Promo code used:</b> ${action.couponCode}` : null,
        referralLine,
      ].filter(Boolean).join("\n");
    } else if (possibleReturning) {
      // New row added, but a username matched an existing subscriber.
      // Joseph needs to decide whether to merge rows or leave as-is.
      adminMessage = [
        newHeader,
        ``,
        typeLine,
        `<b>Name:</b> ${action.name}`,
        `<b>Plan:</b> ${planName}`,
        `<b>TradingView Username:</b> ${action.tradingViewUsername || "(not provided)"}`,
        `<b>Telegram Username:</b> ${action.telegramUsername ? `@${action.telegramUsername}` : "(not provided)"}`,
        `<b>Mobile:</b> ${action.phone || "(not provided)"}`,
        action.couponCode ? `<b>Promo code used:</b> ${action.couponCode}` : null,
        referralLine,
        ``,
        `⚠️ <b>Username matches existing subscriber</b> (${possibleReturning.email}) — may be a returning subscriber who used a different email. Check the sheet and merge rows manually if needed.`,
        ``,
        `<a href="https://docs.google.com/spreadsheets/d/1ycnYJxGUAVBGo7eAUqbRycSyD2ONnA2nslnufMJdeog/edit?gid=0#gid=0">View in Spreadsheet</a>`,
      ].filter(Boolean).join("\n");
    } else {
      adminMessage = [
        newHeader,
        ``,
        typeLine,
        `<b>Name:</b> ${action.name}`,
        `<b>Plan:</b> ${planName}`,
        `<b>TradingView Username:</b> ${action.tradingViewUsername || "(not provided)"}`,
        `<b>Telegram Username:</b> ${action.telegramUsername ? `@${action.telegramUsername}` : "(not provided)"}`,
        `<b>Mobile:</b> ${action.phone || "(not provided)"}`,
        action.couponCode ? `<b>Promo code used:</b> ${action.couponCode}` : null,
        referralLine,
        ``,
        `<a href="https://docs.google.com/spreadsheets/d/1ycnYJxGUAVBGo7eAUqbRycSyD2ONnA2nslnufMJdeog/edit?gid=0#gid=0">View in Spreadsheet</a>`,
      ].filter(Boolean).join("\n");
    }

    // Side effects: welcome email + admin ping + status log + TradingView
    // grant. Run them in parallel so a slow Resend response doesn't delay the
    // Telegram ping. The grant is permanent — removal happens only on ENDED.
    // An invalid username skips the grant (it could only fail) and pings a
    // clear "grant skipped" alert instead; the email's warning note tells the
    // subscriber to send Joseph the correct username.
    await this.runSideEffects("STARTED", [
      ...(tvUsernameInvalid
        ? [
            this.pingTv(
              [
                `<b>⚠️ Invalid TradingView username — grant skipped</b>`,
                `${tvUsername ? `@${tvUsername}` : "(not provided)"} → ${planName} (${action.currentPlan})`,
                `<i>Welcome email asked ${action.name} to WhatsApp/Telegram you with the correct username. Fix col C, then the 3am reconcile (or a manual grant) sorts access.</i>`,
              ].join("\n")
            ),
          ]
        : this.tvGrant(action.tradingViewUsername, action.currentPlan)),
      this.mailer.sendOnboarding({
        email: action.email,
        name: action.name,
        planType: action.currentPlan,
        tvUsername: action.tradingViewUsername,
        telegramUsername: action.telegramUsername,
        billingEndDate: expiryDisplay,
        isTrial: action.isTrial ?? false,
        tvUsernameInvalid,
        referralSource: action.referralSource,
      }),
      this.notifier.notify(adminMessage),
      this.eventLog.record({
        email: action.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: isReactivation
          ? "REACTIVATED"
          : isTrial
            ? "START_TRIAL"
            : "NEW_SUBSCRIPTION",
        plan: action.currentPlan,
        previousPlan:
          existing && existing.currentPlan !== action.currentPlan
            ? existing.currentPlan
            : "",
        price: action.subscriptionPrice,
        coupon: action.couponDiscount,
        detail: [
          `expiry ${expiryDisplay}`,
          action.couponCode ? `code ${action.couponCode}` : null,
          action.referralSource ? `ref ${action.referralSource}` : null,
          possibleReturning
            ? `username matches ${possibleReturning.email}`
            : null,
        ]
          .filter(Boolean)
          .join("; "),
      }),
    ]);

    console.log(
      `STARTED ${action.email} (${action.currentPlan}) — ${
        isReactivation ? "reactivation" : "new"
      }`
    );
  }

  // ===========================================================================
  // RENEWED — quarterly billing cycle was paid.
  // Refresh the dates, bump the subscription count, clear failed-payment count.
  // ===========================================================================
  private async handleRenewed(
    action: Extract<SubscriberAction, { kind: "RENEWED" }>
  ): Promise<void> {
    // Find the subscriber in the sheet. If they're not there, something is
    // off — log it as an admin alert and skip.
    const found = await this.requireSubscription(action.stripeSubscriptionId, "Renewal");
    if (!found) return;
    const { primary: existing, seats } = found;

    const newCount = existing.subscriptionCount + 1;
    const formattedExpiry = formatDisplayDateSGT(action.periodEnd);

    // Duplicate-delivery guard. If the sheet already shows this invoice's
    // period end, this renewal was applied on an earlier delivery — skip so
    // the count doesn't double and no email/ping repeats.
    if (existing.subscriptionExpiry === formattedExpiry) {
      console.log(
        `RENEWED ${existing.email}: expiry already ${formattedExpiry} — duplicate delivery, skipping`
      );
      return;
    }

    // Does the plan this invoice charged for match the sheet? A mismatch means
    // a plan change executed at the period boundary (a scheduled downgrade)
    // but the subscription.updated event hasn't been processed yet — Stripe
    // doesn't guarantee delivery order. In that case this handler applies the
    // plan change itself; when the items event arrives later,
    // handlePlanChanged's same-plan guard finds nothing left to do.
    const planChangedAtBoundary =
      action.planType !== null && action.planType !== existing.currentPlan;

    // Captured BEFORE the bookkeeping overwrites Latest Action: the unpaid
    // trialing→active flip left this marker, meaning this charge is the trial's
    // first payment and the welcome email is still owed (sent after the branch
    // below completes — the Status Log dedup inside makes repeats impossible).
    const welcomeStillOwed = existing.latestAction === "TRIAL_CONVERSION_PENDING";

    if (planChangedAtBoundary || existing.latestAction === "DOWNGRADE_EXECUTED") {
      // Either delivery order lands here:
      //   items event first → handlePlanChanged already wrote the new plan and
      //     left the DOWNGRADE_EXECUTED marker; this invoice confirms payment.
      //   invoice first     → the sheet still shows the old plan; apply the
      //     change now using the plan this invoice actually charged for.
      const oldPlan = planChangedAtBoundary
        ? existing.currentPlan
        : existing.previousPlan;
      const newPlan = planChangedAtBoundary
        ? (action.planType as string)
        : existing.currentPlan;
      let changeKind: "UPGRADED" | "DOWNGRADED" | "PLAN_SWITCH" = "DOWNGRADED";
      if (planChangedAtBoundary) {
        try {
          changeKind = classifyPlanChange(oldPlan, newPlan);
        } catch {
          changeKind = "PLAN_SWITCH"; // sheet plan unrecognised — don't fail the renewal over a label
        }
      }

      const confirmedPatch = (row: Subscriber): SubscriberPatch => ({
        status: "ACTIVE",
        currentPlan: newPlan,
        previousPlan: oldPlan,
        subscriptionPrice: action.subscriptionPrice,
        // null = the invoice showed a discount whose code couldn't be
        // resolved — leave col J as-is rather than blanking a real code.
        ...(action.couponCode !== null ? { couponCode: action.couponCode } : {}),
        subscriptionStart: action.periodStart,
        subscriptionExpiry: action.periodEnd,
        subscriptionCount: row.subscriptionCount + 1,
        failedPaymentCount: 0,
        // The DOWNGRADE_EXECUTED marker (if any) is consumed here — the NEXT
        // renewal takes the normal path below. (Previously latestAction was
        // left as the branch trigger itself, so this confirmation email
        // re-fired every quarter.)
        latestAction: changeKind,
      });
      await this.store.applyUpdate(existing, confirmedPatch(existing));
      await this.updateSeats(seats, confirmedPatch);

      await this.runSideEffects("RENEWED (plan change confirmed)", [
        ...this.tvRemove(existing.tradingViewUsername, oldPlan),
        ...this.tvGrant(existing.tradingViewUsername, newPlan),
        // Each linked seat's access moves with the payer's.
        ...seats.flatMap((seat) => [
          ...this.tvRemove(seat.tradingViewUsername, oldPlan),
          ...this.tvGrant(seat.tradingViewUsername, newPlan),
          ...(planChangedAtBoundary
            ? this.telegramRemoveAfterPlanChange(seat, newPlan, oldPlan)
            : []),
        ]),
        // Only the invoice-first ordering kicks here: in the items-first
        // ordering handlePlanChanged already kicked when it swapped the plan
        // (leaving the DOWNGRADE_EXECUTED marker), so the marker guard
        // prevents a double kick on a fresh sheet read. If a stale read ever
        // let a second pass through anyway, it would be benign — the person is
        // no longer a member, so every group skips and nobody is re-banned.
        ...(planChangedAtBoundary
          ? this.telegramRemoveAfterPlanChange(existing, newPlan, oldPlan)
          : []),
        this.eventLog.record({
          email: existing.email,
          stripeSubscriptionId: action.stripeSubscriptionId,
          action: changeKind,
          plan: newPlan,
          previousPlan: oldPlan,
          price: action.subscriptionPrice,
          coupon: action.couponDiscount,
          detail: `confirmed at renewal; expiry ${formattedExpiry}`,
        }),
        this.mailer.sendPlanChange({
          email: existing.email,
          name: existing.customerName,
          oldPlanType: oldPlan,
          newPlanType: newPlan,
          changeKind,
          telegramUsername: existing.telegramUsername || "",
          tvUsername: existing.tradingViewUsername || "",
          billingEndDate: formattedExpiry,
          // Read before this handler flips TRIAL_* → ACTIVE, so a trialist
          // whose scheduled downgrade just executed is still recognisable.
          onTrial: this.neverJoinedSignalGroups(existing),
        }),
        this.notifier.notify(
          [
            `<b>${changeKind === "DOWNGRADED" ? "⬇️ Downgrade" : "🔀 Plan Change"} Confirmed (Payment Received)</b>`,
            ``,
            `<b>Name:</b> ${existing.customerName}`,
            `<b>Email:</b> ${existing.email}`,
            `<b>From:</b> ${getPlanDisplayName(oldPlan)} (${oldPlan})`,
            `<b>To:</b> ${getPlanDisplayName(newPlan)} (${newPlan})`,
            `<b>New expiry:</b> ${formattedExpiry}`,
            `<b>TradingView:</b> ${existing.tradingViewUsername || "(not in sheet)"}`,
            `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
            ...this.seatsLine(seats),
            ``,
            `<b>Action Required: Change TradingView Indicator Access</b>`,
          ].join("\n")
        ),
      ]);

      console.log(
        `RENEWED (plan change confirmed) ${existing.email}: ${oldPlan} → ${newPlan} (${changeKind})`
      );
      if (welcomeStillOwed) await this.sendDeferredTrialWelcome(existing, action);
      return;
    }

    // Normal renewal — plan unchanged. Col J rides along when the code is
    // known: renewals are the natural sync point that also upgrades any
    // legacy TRUE/FALSE checkbox value to the actual coupon code.
    const renewalPatch = (row: Subscriber): SubscriberPatch => ({
      status: "ACTIVE",
      subscriptionStart: action.periodStart,
      subscriptionExpiry: action.periodEnd,
      ...(action.couponCode !== null ? { couponCode: action.couponCode } : {}),
      latestAction: "RENEWAL",
      subscriptionCount: row.subscriptionCount + 1,
      failedPaymentCount: 0,
    });
    await this.store.applyUpdate(existing, renewalPatch(existing));
    await this.updateSeats(seats, renewalPatch);

    await this.runSideEffects("RENEWED", [
      // No TradingView action on a normal renewal: the grant is permanent and
      // the plan is unchanged. (The reconcile job re-grants anyone who somehow
      // lost access.)
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "RENEWAL",
        plan: existing.currentPlan,
        price: action.subscriptionPrice,
        coupon: action.couponDiscount,
        detail: `subscription #${newCount}; expiry ${formattedExpiry}`,
      }),
      this.notifier.notify(
        [
          `<b>🔄 Renewal Charged</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>New expiry:</b> ${formattedExpiry}`,
          `<b>Subscription #:</b> ${newCount}`,
          ...this.seatsLine(seats),
        ].join("\n")
      ),
    ]);

    console.log(`RENEWED ${existing.email} (${existing.currentPlan})`);

    if (welcomeStillOwed) await this.sendDeferredTrialWelcome(existing, action);
  }

  // ===========================================================================
  // PLAN_CHANGED — subscriber switched plans (e.g. US → ALL_MARKETS).
  // We classify the change (upgrade / downgrade / switch) by comparing prices.
  // ===========================================================================
  private async handlePlanChanged(
    action: Extract<SubscriberAction, { kind: "PLAN_CHANGED" }>
  ): Promise<void> {
    const found = await this.requireSubscription(action.stripeSubscriptionId, "Plan change");
    if (!found) return;
    const { primary: existing, seats } = found;

    const oldPlanType = existing.currentPlan;
    if (oldPlanType === action.newPlanType) {
      // Same plan. Two ways to get here:
      //   - the late-arriving items event after handleRenewed already applied
      //     a period-boundary plan change (delivery-order race) — nothing to do;
      //   - a price-only migration on the same plan (e.g. a grandfathered
      //     subscriber moved to the current price ID) — sync price + coupon to
      //     the sheet and ping Joseph. No customer email either way.
      if (action.previousBillingInterval === "quarter" && action.billingInterval === "year") {
        await this.handleAnnualSwitch(existing, seats, action);
        return;
      }

      const priceDrifted =
        existing.subscriptionPrice !== action.newSubscriptionPrice ||
        existing.couponCode !== (action.newCouponCode ?? "");
      // Any other interval change (year -> quarter): the coupon must follow
      // the interval too, or an annual NAV70/NAV100 survives onto a quarterly price.
      const intervalChanged =
        action.previousBillingInterval !== undefined &&
        action.previousBillingInterval !== action.billingInterval;
      if (!priceDrifted && !intervalChanged) return;

      const priceSyncPatch: SubscriberPatch = {
        subscriptionPrice: action.newSubscriptionPrice,
        couponCode: action.newCouponCode ?? "",
      };
      await this.store.applyUpdate(existing, priceSyncPatch);
      await this.updateSeats(seats, priceSyncPatch);

      await this.runSideEffects("PLAN_CHANGED (price sync)", [
        this.eventLog.record({
          email: existing.email,
          stripeSubscriptionId: action.stripeSubscriptionId,
          action: "PRICE_SYNC",
          plan: existing.currentPlan,
          price: action.newSubscriptionPrice,
          coupon: action.newCouponDiscount,
          detail: `price ${existing.subscriptionPrice} to ${action.newSubscriptionPrice}`,
        }),
        this.notifier.notify(
          [
            `<b>🏷️ Price Updated (same plan)</b>`,
            ``,
            `<b>Name:</b> ${existing.customerName}`,
            `<b>Email:</b> ${existing.email}`,
            `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
            `<b>Plan:</b> ${getPlanDisplayName(oldPlanType)} (${oldPlanType})`,
            `<b>Price:</b> $${existing.subscriptionPrice} → $${action.newSubscriptionPrice} SGD/${action.billingInterval === "year" ? "yr" : "qtr"}`,
          ].join("\n")
        ),
        ...(intervalChanged ? this.syncCoupon(action.stripeSubscriptionId, existing.currentPlan) : []),
      ]);

      console.log(
        `PLAN_CHANGED ${existing.email}: same plan, price ${existing.subscriptionPrice} → ${action.newSubscriptionPrice}`
      );
      return;
    }

    // Compare quarterly prices to label the change.
    const classification = classifyPlanChange(oldPlanType, action.newPlanType);

    const planPatch: SubscriberPatch = {
      currentPlan: action.newPlanType,
      subscriptionPrice: action.newSubscriptionPrice,
      couponCode: action.newCouponCode ?? "",
      previousPlan: oldPlanType,
      // Downgrades get a transient marker: handleRenewed watches for it,
      // sends the deferred confirmation email once payment lands, and flips
      // it to DOWNGRADED. Upgrades/switches record their classification
      // directly.
      latestAction:
        classification === "DOWNGRADED" ? "DOWNGRADE_EXECUTED" : classification,
    };
    await this.store.applyUpdate(existing, planPatch);
    await this.updateSeats(seats, planPatch);

    // Each linked seat's TradingView and Telegram access moves with the payer's.
    // Lazy, so the seats' calls start after the payer's in the side-effect list.
    const seatAccessMoves = (): Promise<unknown>[] =>
      seats.flatMap((seat) => [
        ...this.tvRemove(seat.tradingViewUsername, oldPlanType),
        ...this.tvGrant(seat.tradingViewUsername, action.newPlanType),
        ...this.telegramRemoveAfterPlanChange(seat, action.newPlanType, oldPlanType),
      ]);

    if (classification === "DOWNGRADED") {
      // Downgrade executes at period end, but Stripe doesn't charge the invoice
      // until ~1 hour later. Defer the customer email and Joseph ping to
      // handleRenewed, which fires on invoice.payment_succeeded — so the
      // subscriber only hears about it once payment is confirmed. The sheet
      // write above already happened, so the log records the flip now.
      await this.runSideEffects("PLAN_CHANGED (downgrade executed)", [
        // Self-heal: the coupon should already be right, set when the downgrade
        // was scheduled. If that event was missed or the schedule was built by
        // hand, this is the last moment to fix it before the charge lands.
        // Idempotent — a correct coupon writes nothing.
        ...this.syncCoupon(action.stripeSubscriptionId, action.newPlanType),
        // The downgrade has taken effect now (items already swapped), so move
        // TradingView access to the new plan immediately — even though the
        // customer email is deferred until the confirming payment lands.
        ...this.tvRemove(existing.tradingViewUsername, oldPlanType),
        ...this.tvGrant(existing.tradingViewUsername, action.newPlanType),
        ...this.telegramRemoveAfterPlanChange(existing, action.newPlanType, oldPlanType),
        ...seatAccessMoves(),
        this.eventLog.record({
          email: existing.email,
          stripeSubscriptionId: action.stripeSubscriptionId,
          action: "DOWNGRADE_EXECUTED",
          plan: action.newPlanType,
          previousPlan: oldPlanType,
          price: action.newSubscriptionPrice,
          coupon: action.newCouponDiscount,
          detail: "executed at period end; confirmation deferred until payment lands",
        }),
      ]);
      console.log(
        `PLAN_CHANGED ${existing.email}: ${oldPlanType} → ${action.newPlanType} (DOWNGRADED) — email deferred until payment confirmed`
      );
      return;
    }

    // Upgrades and plan switches are immediate — move access and notify now.
    await this.runSideEffects("PLAN_CHANGED", [
      // An upgrade can cross the tier boundary (single → combo/All Markets),
      // and Stripe applies it immediately, so the coupon has to follow now.
      // There is no UPGRADE_SCHEDULED event to catch this later. The upgrade
      // invoice was already charged without the new coupon, so a live swap
      // also refunds that shortfall (lib/coupon-shortfall.ts).
      ...this.syncCoupon(action.stripeSubscriptionId, action.newPlanType, {
        eventCreated: action.eventCreated,
        subscriber: existing,
        previousPlan: oldPlanType,
      }),
      ...this.tvRemove(existing.tradingViewUsername, oldPlanType),
      ...this.tvGrant(existing.tradingViewUsername, action.newPlanType),
      ...this.telegramRemoveAfterPlanChange(existing, action.newPlanType, oldPlanType),
      ...seatAccessMoves(),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: classification,
        plan: action.newPlanType,
        previousPlan: oldPlanType,
        price: action.newSubscriptionPrice,
        coupon: action.newCouponDiscount,
      }),
      this.mailer.sendPlanChange({
        email: existing.email,
        name: existing.customerName,
        oldPlanType,
        newPlanType: action.newPlanType,
        changeKind: classification,
        telegramUsername: existing.telegramUsername || "",
        tvUsername: existing.tradingViewUsername || "",
        billingEndDate: existing.subscriptionExpiry ?? "",
      }),
      this.notifier.notify(
        [
          `<b>${classification === "UPGRADED" ? "⬆️" : "🔀"} Plan Change: ${classification}</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>From:</b> ${getPlanDisplayName(oldPlanType)} (${oldPlanType})`,
          `<b>To:</b> ${getPlanDisplayName(action.newPlanType)} (${action.newPlanType})`,
          `<b>TradingView:</b> ${existing.tradingViewUsername || "(not in sheet)"}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          ...this.seatsLine(seats),
          ``,
          `<i>TradingView access updated automatically — a separate ✅/🗑️ confirmation follows (❌ if it failed).</i>`,
        ].join("\n")
      ),
    ]);

    console.log(
      `PLAN_CHANGED ${existing.email}: ${oldPlanType} → ${action.newPlanType} (${classification})`
    );
  }

  // ===========================================================================
  // ANNUAL_SWITCH — same plan, quarterly -> yearly (the October 2026 offer).
  // Reached from handlePlanChanged. The annual-switch endpoint already did the
  // Stripe write; this records it, confirms to the subscriber and pings Joseph.
  // An anchor-reset update invoices with billing_reason=subscription_update,
  // so no RENEWED follows — the new expiry is written HERE from periodEnd.
  // ===========================================================================
  private async handleAnnualSwitch(
    existing: Subscriber,
    seats: Subscriber[],
    action: Extract<SubscriberAction, { kind: "PLAN_CHANGED" }>
  ): Promise<void> {
    const onTrial = existing.status.startsWith("TRIAL_");
    const newExpiry = formatDisplayDateSGT(action.periodEnd);

    // Duplicate delivery: the first one already wrote this expiry and price.
    // Stripe only redelivers after a non-2xx; don't email, log or ping twice.
    if (existing.subscriptionExpiry === newExpiry && existing.subscriptionPrice === action.newSubscriptionPrice) {
      console.log(`ANNUAL_SWITCH ${existing.email}: duplicate delivery, already recorded (${newExpiry})`);
      return;
    }

    // The switch clears any scheduled cancellation in Stripe, so undo it here
    // too. The translator suppresses CANCELLATION_UNDONE for this event — this
    // path owns the status flip and the email.
    const status =
      existing.status === "CANCELLATION_SCHEDULED"
        ? "ACTIVE"
        : existing.status === "TRIAL_CANCELLATION_SCHEDULED"
          ? "TRIAL_ACTIVE"
          : undefined;

    const annualPatch: SubscriberPatch = {
      subscriptionPrice: action.newSubscriptionPrice,
      couponCode: action.newCouponCode ?? "",
      subscriptionExpiry: action.periodEnd,
      latestAction: "ANNUAL_SWITCH",
      ...(status ? { status } : {}),
    };
    await this.store.applyUpdate(existing, annualPatch);
    await this.updateSeats(seats, annualPatch);

    await this.runSideEffects("ANNUAL_SWITCH", [
      this.mailer.sendAnnualSwitch({
        email: existing.email,
        name: existing.customerName,
        planType: existing.currentPlan,
        annualPrice: action.newSubscriptionPrice,
        chargedToday: action.chargedToday,
        newExpiry,
        onTrial,
      }),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "ANNUAL_SWITCH",
        plan: existing.currentPlan,
        price: action.newSubscriptionPrice,
        coupon: action.newCouponDiscount,
        detail: `annual; ${onTrial ? "trial, charged at trial end" : `charged ${action.chargedToday ?? "?"} today`}; expiry ${newExpiry}`,
      }),
      this.notifier.notify(
        [
          `<b>📅 Annual switch</b>`,
          ``,
          `<b>Name:</b> ${escapeHtml(existing.customerName)}`,
          `<b>Email:</b> ${escapeHtml(existing.email)}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>Annual price:</b> $${action.newSubscriptionPrice} SGD/yr${action.newCouponCode ? ` (${action.newCouponCode})` : ""}`,
          onTrial
            ? `<b>Charged:</b> at trial end (${newExpiry})`
            : `<b>Charged today:</b> $${action.chargedToday ?? "?"} SGD`,
          `<b>Paid until:</b> ${newExpiry}`,
          ...(status ? [`<b>Scheduled cancellation:</b> cleared (now ${status})`] : []),
        ].join("\n")
      ),
      // NAV30 -> NAV100 etc.: the coupon follows the billing interval.
      ...this.syncCoupon(action.stripeSubscriptionId, existing.currentPlan),
    ]);

    console.log(`ANNUAL_SWITCH ${existing.email} (${existing.currentPlan}) -> ${newExpiry}`);
  }

  // ===========================================================================
  // CANCELLATION_SCHEDULED — subscriber asked to cancel.
  // Access continues until accessEndDate. In Stripe the subscription is still
  // "active" — it just has cancel_at_period_end set.
  // ===========================================================================
  private async handleCancellationScheduled(
    action: Extract<SubscriberAction, { kind: "CANCELLATION_SCHEDULED" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Cancellation scheduled"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    const accessEndDisplay = formatDisplayDateSGT(action.accessEndDate);

    // Status flips to (TRIAL_)CANCELLATION_SCHEDULED so the sheet reflects the
    // subscriber's intent. It becomes (TRIAL_)CANCELLED only when ENDED fires.
    // The trial-prefixed twin is written when they cancel mid-trial — nothing
    // was ever charged, and the sheet has to say so. The Latest Action (col G)
    // is the same event either way.
    const scheduledPatch: SubscriberPatch = {
      status:
        action.isTrial === true
          ? "TRIAL_CANCELLATION_SCHEDULED"
          : "CANCELLATION_SCHEDULED",
      latestAction: "CANCELLATION_SCHEDULED",
      subscriptionExpiry: action.accessEndDate,
    };
    await this.store.applyUpdate(existing, scheduledPatch);
    await this.updateSeats(seats, scheduledPatch);

    // Send the cancellation-confirmation email + admin ping in parallel.
    await this.runSideEffects("CANCELLATION_SCHEDULED", [
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "CANCELLATION_SCHEDULED",
        plan: existing.currentPlan,
        price: existing.subscriptionPrice,
        coupon: existing.couponDiscount,
        detail: `access ends ${accessEndDisplay}`,
      }),
      this.mailer.sendCancellationConfirmation({
        email: existing.email,
        name: existing.customerName,
        planType: existing.currentPlan,
        accessEndDate: accessEndDisplay,
      }),
      this.notifier.notify(
        [
          `<b>⏰ Cancellation Scheduled</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>Access until:</b> ${accessEndDisplay}`,
          ...this.seatsLine(seats),
        ].join("\n")
      ),
    ]);

    console.log(
      `CANCELLATION_SCHEDULED ${existing.email} — access ends ${accessEndDisplay}`
    );
  }

  // ===========================================================================
  // CANCELLATION_UNDONE — subscriber reversed a scheduled cancellation.
  // Flip status back to ACTIVE (TRIAL_ACTIVE if they are still in their free
  // trial — undoing a cancellation doesn't convert anyone). No customer email.
  // ===========================================================================
  private async handleCancellationUndone(
    action: Extract<SubscriberAction, { kind: "CANCELLATION_UNDONE" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Cancellation undone"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    const undonePatch: SubscriberPatch = {
      status: action.isTrial === true ? "TRIAL_ACTIVE" : "ACTIVE",
      latestAction: "UNDO_CANCELLATION",
    };
    await this.store.applyUpdate(existing, undonePatch);
    await this.updateSeats(seats, undonePatch);

    await this.runSideEffects("CANCELLATION_UNDONE", [
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "UNDO_CANCELLATION",
        plan: existing.currentPlan,
        detail: `expiry ${existing.subscriptionExpiry}`,
      }),
      this.mailer.sendCancellationUndone({
        email: existing.email,
        name: existing.customerName,
        planType: existing.currentPlan,
      }),
      this.notifier.notify(
        [
          `<b>↩️ Cancellation Undone</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>Subscription expiry:</b> ${existing.subscriptionExpiry}`,
        ].join("\n")
      ),
    ]);

    console.log(`CANCELLATION_UNDONE ${existing.email}`);
  }

  // ===========================================================================
  // CANCELLATION_REASON_RECEIVED — Stripe sent a follow-up event with the
  // reason/comment the subscriber selected after confirming their cancellation.
  // No sheet update needed — just ping Joseph with the reason.
  // ===========================================================================
  private async handleCancellationReasonReceived(
    action: Extract<SubscriberAction, { kind: "CANCELLATION_REASON_RECEIVED" }>
  ): Promise<void> {
    const existing = await this.requireSubscriber(
      action.stripeSubscriptionId,
      "Cancellation reason received"
    );
    if (!existing) return;

    await this.runSideEffects("CANCELLATION_REASON_RECEIVED", [
      this.notifier.notify(
        [
          `<b>💬 Cancellation Reason</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Reason:</b> ${action.cancellationFeedback || "Not provided"}`,
        ].join("\n")
      ),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "CANCELLATION_REASON",
        plan: existing.currentPlan,
        detail:
          [action.cancellationFeedback, action.cancellationComment]
            .filter(Boolean)
            .join("; ") || "not provided",
      }),
    ]);

    console.log(
      `CANCELLATION_REASON_RECEIVED ${existing.email}: ${action.cancellationFeedback}`
    );
  }

  // ===========================================================================
  // TRIAL_CONVERTED — a free trial's first charge went through (trialing →
  // active). The date/count bookkeeping rides on the RENEWED event that fires
  // on the same charge, so here we only send the "you're now a full subscriber"
  // welcome — which reveals the announcement channel and signal groups that were
  // deliberately withheld during the trial — and log/ping. Order-independent
  // with RENEWED: this touches the email, RENEWED touches the dates.
  // ===========================================================================
  private async handleTrialConverted(
    action: Extract<SubscriberAction, { kind: "TRIAL_CONVERTED" }>
  ): Promise<void> {
    const existing = await this.requireSubscriber(
      action.stripeSubscriptionId,
      "Trial converted"
    );
    if (!existing) return;

    const planName = getPlanDisplayName(action.planType);
    const billing = formatDisplayDateSGT(action.periodEnd);

    await this.runSideEffects("TRIAL_CONVERTED", [
      this.mailer.sendTrialConverted({
        email: existing.email,
        name: existing.customerName,
        planType: action.planType,
        billingEndDate: billing,
        telegramUsername: existing.telegramUsername,
      }),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "TRIAL_CONVERTED",
        plan: action.planType,
        detail: `Trial converted to paid; next billing ${billing}`,
      }),
      this.notifier.notify(
        [
          `<b>🎓 Trial converted to paid</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Plan:</b> ${planName} (${action.planType})`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Next billing:</b> ${billing}`,
          ``,
          `<i>Welcome email sent (channel + signal groups revealed).</i>`,
        ].join("\n")
      ),
    ]);

    console.log(`TRIAL_CONVERTED ${existing.email} → ${action.planType}`);
  }

  // ===========================================================================
  // TRIAL_CONVERSION_PENDING — the trial flipped to active but the invoice
  // isn't paid yet (Stripe bills cohort trial ends up to an hour after the
  // flip — observed 9 Aug 2026, when all 20 welcomes were suppressed for it).
  // Leave a marker in Latest Action; handleRenewed watches for it and sends
  // the deferred welcome when the charge lands. Status is untouched — the row
  // stays TRIAL_* until money moves. If no charge ever comes (a trial ended
  // by mistake — the 2026-08-03 incident shape), the marker just sits there
  // and the ping below is the investigation trigger.
  // ===========================================================================
  private async handleTrialConversionPending(
    action: Extract<SubscriberAction, { kind: "TRIAL_CONVERSION_PENDING" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Trial conversion pending"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    const pendingPatch: SubscriberPatch = { latestAction: "TRIAL_CONVERSION_PENDING" };
    await this.store.applyUpdate(existing, pendingPatch);
    await this.updateSeats(seats, pendingPatch);

    await this.runSideEffects("TRIAL_CONVERSION_PENDING", [
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "TRIAL_CONVERSION_PENDING",
        plan: existing.currentPlan,
        detail: "trial flipped to active without a paid invoice; welcome deferred to payment",
      }),
      this.notifier.notify(
        [
          `<b>⏳ Trial Ended — Awaiting First Charge</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          ``,
          `Welcome email deferred until the charge lands (normal at a cohort ` +
            `trial end). If no renewal ping follows within a few hours, ` +
            `investigate — the trial may have been ended without a charge.`,
        ].join("\n")
      ),
    ]);

    console.log(`TRIAL_CONVERSION_PENDING ${existing.email} — welcome deferred`);
  }

  /**
   * The second half of TRIAL_CONVERSION_PENDING: called by handleRenewed when
   * the charge lands on a row still carrying the marker. The Status Log is the
   * dedup authority — every welcome sender records TRIAL_CONVERTED there — so
   * a welcome already sent by the flip event or the manual
   * send-missed-trial-welcomes script is never repeated. If the log can't be
   * read, the welcome is withheld and Joseph pinged: a missed welcome can be
   * resent, a double-send can't be unsent (same trade-off as the paid-invoice
   * guard in the translator).
   */
  private async sendDeferredTrialWelcome(
    subscriber: Subscriber,
    action: Extract<SubscriberAction, { kind: "RENEWED" }>
  ): Promise<void> {
    let alreadySent: boolean;
    try {
      alreadySent = await this.eventLog.hasRecorded(
        action.stripeSubscriptionId,
        "TRIAL_CONVERTED"
      );
    } catch (error) {
      console.error(
        `Deferred welcome for ${subscriber.email}: Status Log read failed — withholding`,
        error
      );
      await this.notifier.notify(
        [
          `<b>⚠️ Deferred Trial Welcome NOT Sent</b>`,
          ``,
          `<b>Email:</b> ${subscriber.email}`,
          `Couldn't read the Status Log to confirm the welcome wasn't already sent, ` +
            `so nothing was emailed. Send it by hand: ` +
            `<code>npx tsx --env-file=.env scripts/send-missed-trial-welcomes.mts</code>`,
        ].join("\n")
      );
      return;
    }

    if (alreadySent) {
      console.log(
        `Deferred welcome for ${subscriber.email}: TRIAL_CONVERTED already logged — skipping`
      );
      return;
    }

    await this.handleTrialConverted({
      kind: "TRIAL_CONVERTED",
      stripeSubscriptionId: action.stripeSubscriptionId,
      planType: action.planType ?? subscriber.currentPlan,
      periodEnd: action.periodEnd,
      billingInterval: action.billingInterval ?? "quarter",
    });
  }

  // ===========================================================================
  // ENDED — subscription fully over.
  // Flip status to CANCELLED (TRIAL_CANCELLED when the trial never converted)
  // and remove TradingView access automatically (see tvRemove below). The
  // username is still included in the ping so a failed removal can be done by
  // hand.
  // ===========================================================================
  private async handleEnded(
    action: Extract<SubscriberAction, { kind: "ENDED" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Subscription ended"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    // Duplicate delivery guard — the same shape as STARTED's ("already in the
    // sheet") and RENEWED's ("expiry already matches").
    //
    // Stripe redelivers after a non-2xx. Everything below this point that can
    // throw — requireSubscriber, store.applyUpdate — runs BEFORE the row reads
    // cancelled; every side effect after it is wrapped and cannot reject. So a
    // row already reading CANCELLED (or TRIAL_CANCELLED, the unconverted-trial
    // twin) means the first delivery got past the write, and re-running would
    // re-send the "your subscription has ended" email that wasScheduled
    // deliberately suppressed the first time round (the status is no longer
    // (TRIAL_)CANCELLATION_SCHEDULED on the redelivery), plus a duplicate log
    // row, a duplicate ping, and a redundant TradingView + Telegram removal.
    //
    // Per this repo's convention, duplicate deliveries log nothing: return
    // silently apart from the console line.
    if (existing.status === "CANCELLED" || existing.status === "TRIAL_CANCELLED") {
      console.log(
        `ENDED ${existing.email} — duplicate delivery, row is already cancelled (skipped)`
      );
      return;
    }

    // A free trial that ended without ever converting (subscriber cancelled
    // during the trial). Gets the win-back note instead of the normal ended
    // email — nothing was charged, so "your subscription has ended" is wrong.
    const isWinback = action.wasUnconvertedTrial === true;

    // Was the cancellation already scheduled via the portal? If so, the
    // subscriber already got a confirmation email when they cancelled — don't
    // send another one. Only email on immediate/forced cancellations. Both the
    // paid status and its trial twin count as scheduled.
    const wasScheduled =
      existing.status === "CANCELLATION_SCHEDULED" ||
      existing.status === "TRIAL_CANCELLATION_SCHEDULED";

    // TRIAL_CANCELLED when the action says the trial never converted OR the row
    // itself is still trialing; CANCELLED otherwise. The flag alone decides the
    // EMAIL (it is the authority on "nothing was ever charged"), but a row still
    // reading TRIAL_* must never land on a paid terminal status — that would
    // claim revenue the sheet never saw. In the one pathological ordering where
    // a conversion charge did succeed and its events were never processed before
    // the subscription was deleted, this mislabels the row TRIAL_CANCELLED,
    // which is the harmless direction: both statuses bar access identically.
    const endedPatch: SubscriberPatch = {
      status:
        isWinback ||
        existing.status === "TRIAL_ACTIVE" ||
        existing.status === "TRIAL_CANCELLATION_SCHEDULED"
          ? "TRIAL_CANCELLED"
          : "CANCELLED",
    };
    await this.store.applyUpdate(existing, endedPatch);
    await this.updateSeats(seats, endedPatch);

    const tasks: Promise<unknown>[] = [
      // The subscription is fully over — remove TradingView access now (grants
      // are permanent, so this is the point they lose it). Mirrors the Telegram
      // bot kicking members whose status is barred: CANCELLED and
      // TRIAL_CANCELLED (access.py BARRED_STATUSES).
      ...this.tvRemove(existing.tradingViewUsername, existing.currentPlan),
      // Telegram access ends at the same moment TradingView access does.
      ...this.telegramRemove(existing),
      // Linked seats lose their access in the same pass, each by their own
      // usernames (the Telegram removal withholds every row of this
      // subscription from the entitlement check, so neither can keep the other).
      ...seats.flatMap((seat) => [
        ...this.tvRemove(seat.tradingViewUsername, seat.currentPlan),
        ...this.telegramRemove(seat),
      ]),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "ENDED",
        plan: existing.currentPlan,
        price: existing.subscriptionPrice,
        coupon: existing.couponDiscount,
        detail: isWinback
          ? "trial ended without converting"
          : wasScheduled
            ? "scheduled cancellation completed"
            : "immediate cancellation",
      }),
      this.notifier.notify(
        [
          isWinback ? `<b>🥲 Trial ended (not converted)</b>` : `<b>❗ Subscription Ended</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>TradingView:</b> ${existing.tradingViewUsername || "(not in sheet)"}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          ...this.seatsLine(seats),
          ``,
          isWinback
            ? `<i>Win-back email sent. TradingView access removed automatically — a separate 🗑️ confirmation follows (❌ if it failed).</i>`
            : `<i>TradingView access removed automatically — a separate 🗑️ confirmation follows (❌ if it failed).</i>`,
        ].join("\n")
      ),
    ];

    if (isWinback) {
      tasks.push(
        this.mailer.sendTrialWinback({
          email: existing.email,
          name: existing.customerName,
          planType: existing.currentPlan,
        })
      );
    } else if (!wasScheduled) {
      tasks.push(
        this.mailer.sendSubscriptionEnded({
          email: existing.email,
          name: existing.customerName,
          planType: existing.currentPlan,
        })
      );
    }

    await this.runSideEffects("ENDED", tasks);

    console.log(
      `ENDED ${existing.email} (${isWinback ? "trial not converted" : wasScheduled ? "scheduled" : "immediate"})`
    );
  }

  // ===========================================================================
  // PAYMENT_FAILED — a renewal attempt failed.
  // Bump the failed counter, email the customer with instructions to update
  // their card, and ping the admin.
  // ===========================================================================
  private async handlePaymentFailed(
    action: Extract<SubscriberAction, { kind: "PAYMENT_FAILED" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Payment failed"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    const newFailedCount = existing.failedPaymentCount + 1;
    // `nextAttemptDate` may be null when Stripe has stopped retrying.
    const nextAttemptDisplay = action.nextAttemptDate
      ? formatDisplayDateSGT(action.nextAttemptDate)
      : undefined;

    await this.store.applyUpdate(existing, {
      status: "PAYMENT_FAILED",
      failedPaymentCount: newFailedCount,
    });
    await this.updateSeats(seats, (seat) => ({
      status: "PAYMENT_FAILED",
      failedPaymentCount: seat.failedPaymentCount + 1,
    }));

    await this.runSideEffects("PAYMENT_FAILED", [
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "PAYMENT_FAILED",
        plan: existing.currentPlan,
        detail: `attempt ${action.attemptCount}; next retry ${
          nextAttemptDisplay || "none - final attempt"
        }`,
      }),
      this.mailer.sendPaymentFailed({
        email: existing.email,
        name: existing.customerName,
        planType: existing.currentPlan,
        attemptCount: action.attemptCount,
        nextAttemptDate: nextAttemptDisplay,
      }),
      this.notifier.notify(
        [
          `<b>❌ Payment Failed</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>Attempt:</b> ${action.attemptCount}`,
          `<b>Next retry:</b> ${nextAttemptDisplay || "(none — final attempt)"}`,
        ].join("\n")
      ),
    ]);

    console.log(
      `PAYMENT_FAILED ${existing.email} (attempt ${action.attemptCount})`
    );
  }

  // ===========================================================================
  // DOWNGRADE_SCHEDULED — subscriber queued a downgrade via the customer portal.
  // The current plan is unchanged; it only flips at period end when the Stripe
  // subscription schedule executes. Record the intent and ping Joseph — no
  // customer email, no TradingView action needed yet.
  // ===========================================================================
  // Signal groups are revealed only at conversion (TRIAL_CONVERTED), so a row
  // still on a TRIAL_* status has never been in any of them — plan-change
  // emails must not tell these subscribers to leave groups they never joined.
  // A trialist whose first charge failed reads PAYMENT_FAILED instead, but the
  // TRIAL_CONVERSION_PENDING marker says the conversion welcome is still owed,
  // so the groups were never revealed to them either.
  private neverJoinedSignalGroups(subscriber: Subscriber): boolean {
    return (
      subscriber.status.startsWith("TRIAL_") ||
      subscriber.latestAction === "TRIAL_CONVERSION_PENDING"
    );
  }

  private async handleDowngradeScheduled(
    action: Extract<SubscriberAction, { kind: "DOWNGRADE_SCHEDULED" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Downgrade scheduled"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    // Guard against a missing/zero periodEnd from the webhook payload —
    // Stripe types it as number but it can be undefined in some test-mode events.
    const periodEndDate = action.periodEnd ? new Date(action.periodEnd * 1000) : null;
    const periodEndDisplay = periodEndDate
      ? formatDisplayDateSGT(periodEndDate)
      : "(date unknown)";

    await this.store.applyUpdate(existing, { latestAction: "DOWNGRADE_SCHEDULED" });
    await this.updateSeats(seats, { latestAction: "DOWNGRADE_SCHEDULED" });

    await this.runSideEffects("DOWNGRADE_SCHEDULED", [
      // The schedule now holds the pending (lower) plan. If that crosses the
      // single ↔ combo/all boundary the coupon must move with it, into the
      // PHASE — a sub-level discount is replaced by the phase's list when the
      // phase executes, so fixing it here is the only thing that survives.
      ...this.syncCoupon(action.stripeSubscriptionId, action.pendingPlanType),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "DOWNGRADE_SCHEDULED",
        plan: action.currentPlanType,
        detail: `pending ${action.pendingPlanType}; effective ${periodEndDisplay}`,
      }),
      this.mailer.sendDowngradeScheduled({
        email: existing.email,
        name: existing.customerName,
        currentPlanType: action.currentPlanType,
        pendingPlanType: action.pendingPlanType,
        effectiveDate: periodEndDisplay,
        telegramUsername: existing.telegramUsername || "",
        tvUsername: existing.tradingViewUsername || "",
        onTrial: this.neverJoinedSignalGroups(existing),
      }),
      this.notifier.notify(
        [
          `<b>📋 Downgrade Scheduled — no action needed yet</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>From:</b> ${getPlanDisplayName(action.currentPlanType)} (${action.currentPlanType})`,
          `<b>To:</b> ${getPlanDisplayName(action.pendingPlanType)} (${action.pendingPlanType})`,
          `<b>Effective:</b> ${periodEndDisplay}`,
          ``,
          `<i>TradingView and Telegram access unchanged until then.</i>`,
        ].join("\n")
      ),
    ]);

    console.log(
      `DOWNGRADE_SCHEDULED ${existing.email}: ${action.currentPlanType} → ${action.pendingPlanType}, effective ${periodEndDisplay}`
    );
  }

  // ===========================================================================
  // DOWNGRADE_UNDONE — subscriber cancelled a previously scheduled downgrade.
  // The subscription schedule was released; the current plan is unchanged.
  // No customer email needed — just update the sheet and ping Joseph.
  // ===========================================================================
  private async handleDowngradeUndone(
    action: Extract<SubscriberAction, { kind: "DOWNGRADE_UNDONE" }>
  ): Promise<void> {
    const found = await this.requireSubscription(
      action.stripeSubscriptionId,
      "Downgrade undone"
    );
    if (!found) return;
    const { primary: existing, seats } = found;

    await this.store.applyUpdate(existing, { latestAction: "UNDO_DOWNGRADE" });
    await this.updateSeats(seats, { latestAction: "UNDO_DOWNGRADE" });

    await this.runSideEffects("DOWNGRADE_UNDONE", [
      // The DOWNGRADE_SCHEDULED sync already moved the coupon DOWN to the
      // pending tier (into the phases, which propagates to the sub level).
      // Releasing the schedule reverts the plan but not the discount, so
      // without this the subscriber keeps the lower coupon on the plan they
      // stayed on — the matthew.ooi92 case, 2026-08-12. Sync against the plan
      // that survives, from the action rather than the sheet: this handler
      // writes no plan, so a stale row would re-sync to the wrong tier.
      ...this.syncCoupon(action.stripeSubscriptionId, action.currentPlanType),
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "UNDO_DOWNGRADE",
        plan: existing.currentPlan,
        detail: `cancelled change to ${action.pendingPlanType}`,
      }),
      this.mailer.sendDowngradeUndone({
        email: existing.email,
        name: existing.customerName,
        planType: existing.currentPlan,
        pendingPlanType: action.pendingPlanType,
      }),
      this.notifier.notify(
        [
          `<b>↩️ Scheduled Downgrade Cancelled</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Cancelled change:</b> ${getPlanDisplayName(action.currentPlanType)} → ${getPlanDisplayName(action.pendingPlanType)}`,
          `<b>Stays on:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          ``,
          `<i>Subscriber cancelled their scheduled downgrade. No action needed.</i>`,
        ].join("\n")
      ),
    ]);

    console.log(`DOWNGRADE_UNDONE ${existing.email}`);
  }

  // ===========================================================================
  // COUPON_CHANGED — Joseph applied or removed the Pepperstone discount coupon.
  // Updates the price and checkbox in the sheet; pings Joseph to confirm.
  // No customer email — this is an internal operation.
  // ===========================================================================
  private async handleCouponChanged(
    action: Extract<SubscriberAction, { kind: "COUPON_CHANGED" }>
  ): Promise<void> {
    const found = await this.requireSubscription(action.stripeSubscriptionId, "Coupon changed");
    if (!found) return;
    const { primary: existing, seats } = found;

    // Nothing the subscriber pays or the sheet shows has changed — e.g. the
    // coupon sync (or the stack-pepperstone-coupons migration) added the
    // missing half of the NAV21 + NAV30 pair, which doesn't apply to this
    // plan. Stay quiet: a ping per partner-add would bury the real ones.
    if (
      existing.subscriptionPrice === action.newSubscriptionPrice &&
      (existing.couponCode ?? "") === (action.couponCode ?? "")
    ) {
      console.log(
        `COUPON_CHANGED ${existing.email}: no visible change (price ${action.newSubscriptionPrice}, code ${action.couponCode ?? "none"}) — silent`
      );
      return;
    }

    const couponPatch: SubscriberPatch = {
      subscriptionPrice: action.newSubscriptionPrice,
      couponCode: action.couponCode ?? "",
    };
    await this.store.applyUpdate(existing, couponPatch);
    await this.updateSeats(seats, couponPatch);

    const verb = action.couponDiscount
      ? `Discount applied${action.couponCode ? ` (${action.couponCode})` : ""}`
      : "Discount removed";
    await this.runSideEffects("COUPON_CHANGED", [
      this.eventLog.record({
        email: existing.email,
        stripeSubscriptionId: action.stripeSubscriptionId,
        action: "COUPON_CHANGED",
        plan: existing.currentPlan,
        price: action.newSubscriptionPrice,
        coupon: action.couponDiscount,
        detail: verb,
      }),
      this.notifier.notify(
        [
          `<b>🏷️ ${verb}</b>`,
          ``,
          `<b>Name:</b> ${existing.customerName}`,
          `<b>Email:</b> ${existing.email}`,
          `<b>Telegram:</b> ${existing.telegramUsername ? `@${existing.telegramUsername}` : "(not in sheet)"}`,
          `<b>Plan:</b> ${getPlanDisplayName(existing.currentPlan)} (${existing.currentPlan})`,
          `<b>New price:</b> $${action.newSubscriptionPrice} SGD/qtr`,
        ].join("\n")
      ),
    ]);

    console.log(
      `COUPON_CHANGED ${existing.email}: discount=${action.couponDiscount}, price=${action.newSubscriptionPrice}`
    );
  }

  // ===========================================================================
  // Helper: run a handler's email/Telegram side effects without letting a
  // failure escape.
  //
  // By the time these run, the sheet write has already succeeded. If a send
  // threw here, the webhook would return 500 and Stripe would redeliver the
  // whole event — re-applying sheet writes and re-sending whatever DID go
  // out. Instead: let every send settle, log any failures, and best-effort
  // alert Joseph so a broken Resend key or Telegram outage is visible.
  // ===========================================================================
  private async runSideEffects(
    context: string,
    tasks: Promise<unknown>[]
  ): Promise<void> {
    const results = await Promise.allSettled(tasks);
    const failures = results
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
    if (failures.length === 0) return;

    console.error(`${context}: side effect failed:`, failures.join(" | "));
    try {
      await this.notifier.notify(
        [
          `<b>⚠️ ${context}: a side effect failed</b>`,
          ``,
          ...failures,
          ``,
          `<i>The sheet was already updated — only the action(s) above failed. Check Resend / Telegram / TradingView (if a grant/remove failed, do it manually and refresh the session cookie if needed).</i>`,
        ].join("\n")
      );
    } catch (notifyErr) {
      console.error(`${context}: failure alert also failed:`, notifyErr);
    }
  }

  // ===========================================================================
  // Helper used by every non-STARTED handler.
  //
  // Look up a subscriber by their Stripe subscription ID. If they're not in
  // the sheet (which would be weird — it means we missed their original
  // checkout event), notify the admin and return null so the handler can bail
  // out.
  // ===========================================================================
  private async requireSubscriber(
    subscriptionId: string,
    context: string
  ): Promise<Subscriber | null> {
    const existing = await this.store.findBySubscriptionId(subscriptionId);
    if (!existing) {
      await this.notifier.notify(
        `<b>⚠️ ${context} but no sheet row found</b>\nSub: ${subscriptionId}`
      );
      return null;
    }
    return existing;
  }

  // ===========================================================================
  // Linked seats — several sheet rows on ONE Stripe subscription.
  //
  // A subscription with item quantity 2 (TK Cheong + his wife Michelle, rows 4
  // and 5) is one Stripe object but two people, each with their own TradingView
  // and Telegram usernames. The second person gets their own row carrying the
  // payer's subscription ID in col O. Every handler that writes the sheet must
  // reach every one of those rows — otherwise the seat's expiry never moves on
  // renewal and its status never flips on ENDED (the 2026-08-03 / 2026-11-03
  // incidents: a blank col O made the seat a comp, and comp-expiry cancelled
  // her every quarter).
  //
  // The PRIMARY is the first match in sheet order — the payer's row, the one
  // findBySubscriptionId has always returned — so customer emails, Status Log
  // rows and duplicate-delivery guards keep working off it unchanged. SEATS are
  // the remaining rows: they get the same sheet patch (own counters), and their
  // own TradingView/Telegram access moves with the payer's.
  // ===========================================================================
  private async requireSubscription(
    subscriptionId: string,
    context: string
  ): Promise<{ primary: Subscriber; seats: Subscriber[] } | null> {
    const rows = await this.store.findAllBySubscriptionId(subscriptionId);
    if (rows.length === 0) {
      await this.notifier.notify(
        `<b>⚠️ ${context} but no sheet row found</b>\nSub: ${subscriptionId}`
      );
      return null;
    }
    return { primary: rows[0], seats: rows.slice(1) };
  }

  /** Apply a patch (or a per-row patch) to every linked seat, in sheet order. */
  private async updateSeats(
    seats: Subscriber[],
    patch: SubscriberPatch | ((seat: Subscriber) => SubscriberPatch)
  ): Promise<void> {
    for (const seat of seats) {
      await this.store.applyUpdate(seat, typeof patch === "function" ? patch(seat) : patch);
    }
  }

  /** Admin-ping line naming the linked seats; empty when there are none. */
  private seatsLine(seats: Subscriber[]): string[] {
    if (seats.length === 0) return [];
    const list = seats
      .map((seat) => {
        const tv = seat.tradingViewUsername
          ? escapeHtml(seat.tradingViewUsername)
          : "(no TradingView)";
        const tg = seat.telegramUsername ? ` / @${escapeHtml(seat.telegramUsername)}` : "";
        return `${tv}${tg}`;
      })
      .join(", ");
    return [`<b>Linked seats (${seats.length}):</b> ${list}`];
  }
}
