# Stripe Webhook — RHO Navigator

Serverless function that replaces the Zapier automation for handling Stripe subscription events.

## What it does

| Event | Actions |
|-------|---------|
| `checkout.session.completed` | Appends new row OR updates existing row (returning subscriber match by email). Sends onboarding email. Pings admin Telegram. |
| `invoice.payment_succeeded` (`subscription_cycle` only) | Updates start, expiry, last payment date. Sets Latest Action = RENEWAL. Increments Subscription Count. Resets Failed Payment Count. Pings admin. |
| `invoice.payment_failed` | Increments Failed Payment Count. Emails subscriber to update card. Pings admin. |
| `customer.subscription.updated` (plan change) | Updates Plan Type + Subscription Price + Coupon Discount + Previous Plan Type. Sets Latest Action = UPGRADED / DOWNGRADED / PLAN_SWITCH based on price comparison. Pings admin. |
| `customer.subscription.updated` (`cancel_at_period_end` → true) | Sets Status + Latest Action = CANCELLATION_SCHEDULED (access continues until period end). Emails subscriber cancellation confirmation with Undo Cancellation button. Pings admin. |
| `customer.subscription.updated` (coupon applied/removed) | Updates Subscription Price + Coupon Discount checkbox. No customer email. Pings admin. |
| `customer.subscription.deleted` | Sets Status = CANCELLED. Pings admin. |

Other Stripe events are logged and ignored.

## Sheet schema (A–P webhook block, Q–S manual, T attribution)

Data rows start at row 2; row 1 is a header row.

| Col | Header | Notes |
|---|---|---|
| A | Email | |
| B | Customer Name | |
| C | TradingView Username | |
| D | Telegram Username | |
| E | Status | `ACTIVE` / `PAYMENT_FAILED` / `CANCELLATION_SCHEDULED` / `CANCELLED` / `TRIAL_ACTIVE` / `TRIAL_CANCELLATION_SCHEDULED` / `TRIAL_CANCELLED` — trial variants behave like their paid counterparts for access; `TRIAL_CANCELLED` = trial ended without converting; conversion lands on plain `ACTIVE` |
| F | Current Plan | |
| G | Latest Action | Cell background: 🟡 yellow for `CANCELLATION_SCHEDULED` / `DOWNGRADE_SCHEDULED`; 🟢 green for `UPGRADED` / `UNDO_CANCELLATION`; white for all others |
| H | Previous Plan | |
| I | Subscription Price | Effective price after any coupon |
| J | Coupon Discount | Checkbox — TRUE if Pepperstone 12.5% discount is active |
| K | Subscription Start | |
| L | Subscription Expiry | |
| M | Subscription Count | |
| N | Failed Payment Count | |
| O | Stripe Subscription ID | |
| P | Telegram User ID | Filled by bot.py |
| Q | Indicator Invited | **Manual (Joseph)** — never written by code |
| R | NOTES | **Manual (Joseph)** — never written by code |
| S | Pepperstone Acc | **Manual (Joseph)** — never written by code |
| T | Referral Source | Partner attribution from checkout `client_reference_id` (e.g. `drwealth`). Written on new subscription; reactivations fill only an empty cell. |

**Latest Action values:** `NEW_SUBSCRIPTION`, `START_TRIAL` (trial sign-ups; paid sign-ups keep `NEW_SUBSCRIPTION`), `RENEWAL`, `UPGRADED`, `DOWNGRADED`, `PLAN_SWITCH`, `CANCELLATION_SCHEDULED`, `DOWNGRADE_SCHEDULED`, `UNDO_CANCELLATION`, `UNDO_DOWNGRADE`, `REACTIVATED`.

**Column J setup:** format this column as a checkbox in Google Sheets (Format → Number → Checkbox). The webhook writes `TRUE`/`FALSE` as text with `USER_ENTERED` input, which Sheets interprets as a checkbox value.

## Environment variables

Set these in the [Vercel dashboard](https://vercel.com/dashboard) under Settings > Environment Variables.

| Variable | Description |
|----------|-------------|
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_live_...` or `sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Webhook signing secret (`whsec_...`) — generated when you create the endpoint in Stripe |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Full JSON key for a Google service account, pasted as a single line. The service account needs Editor access to the spreadsheet. |
| `GOOGLE_SHEET_ID` | The spreadsheet ID from the Google Sheets URL (`https://docs.google.com/spreadsheets/d/{THIS_PART}/edit`) |
| `GOOGLE_SHEET_TAB_NAME` | Tab name within the spreadsheet. Defaults to `Subscribers`. Use a different name when pointing at the test sheet. |
| `GOOGLE_SHEET_LOG_TAB_NAME` | Optional. Tab name for the append-only Status Log (lifecycle event history). Defaults to `Status Log`. The tab must exist with headers in row 1 — the webhook appends but never creates it. |
| `RESEND_API_KEY` | API key from [Resend](https://resend.com) (`re_...`) |
| `FROM_EMAIL` | Sender address for subscriber emails (must be verified in Resend) |
| `BCC_EMAIL` | Optional. BCC every outgoing email here. |
| `TELEGRAM_BOT_TOKEN` | Bot token for admin notifications (`123456:ABC-DEF...`) |
| `ADMIN_CHAT_ID` | Joseph's Telegram chat ID for receiving admin alerts |
| `TELEGRAM_INVITE_HK` | Telegram invite link for the HK Market group |
| `TELEGRAM_INVITE_SG` | Telegram invite link for the SG Market group |
| `TELEGRAM_INVITE_US` | Telegram invite link for the US Market group |
| `TELEGRAM_INVITE_FXMC` | Telegram invite link for the FXMC Market group |
| `UNDO_CANCELLATION_LINK` | **Deprecated / no longer required.** The "Undo Cancellation" button now links to `BILLING_PORTAL_LINK` directly (same URL as the billing portal). Safe to leave unset. |
| `REMINDER_BOT_TOKEN` | Bot token for @RobinHoReminderBot (`api/telegram-reminder.ts` — refresher-session reminder sign-ups) |
| `REMINDER_WEBHOOK_SECRET` | Secret token registered with Telegram via `setWebhook`; the reminder webhook rejects requests without it |
| `TELEGRAM_CHAT_HK` | HK signal group chat ID (`-1003174239460`) |
| `TELEGRAM_CHAT_SG` | SG signal group chat ID (`-1003120184464`) |
| `TELEGRAM_CHAT_US` | US signal group chat ID (`-1002970318018`) |
| `TELEGRAM_CHAT_FXMC` | FXMC signal group chat ID (`-1002929109438`) |
| `TELEGRAM_CHAT_MAIN` | Main subscribers group chat ID (`-1003175647154`) |
| `TELEGRAM_KICK_WHITELIST` | Comma-separated usernames never removed. Mirrors `config.py` `WHITELIST`: `Joseph_Ho,robinhosa,noahiee,christianadr` |
| `TELEGRAM_KICK_DRY_RUN` | **Fails safe, deliberately: only the exact value `false` goes live.** The value is trimmed and lower-cased, so `false`, `FALSE` and `" False "` all mean live. *Everything else* stays in dry-run (report what would be removed, remove nothing) — unset, blank, `true`, a typo like `flase`, or a var that exists in Vercel's Preview scope but not Production. This is inverted from the usual "unset means off" convention on purpose: the governing rule of this feature is *never remove someone who shouldn't be removed*, so going live has to be a deliberate act and no mistake can cause one. |
| `TELEGRAM_WEBHOOK_SECRET` | Secret registered with Telegram via `setWebhook` for the join guard (`api/telegram-webhook.ts`); Telegram echoes it back on every delivery, and the endpoint 403s any request whose `X-Telegram-Bot-Api-Secret-Token` header doesn't match. If unset, the endpoint is dead — every request is rejected, deliberately. |
| `TELEGRAM_JOIN_DRY_RUN` | Join guard report-only mode. Fail-safe, same semantics as `TELEGRAM_KICK_DRY_RUN`: only the literal `false` (trimmed, case-insensitive) enforces — kicks **and** col-P writes. Anything else logs and pings the verdict but touches nothing. |
| `TELEGRAM_SWEEP_DRY_RUN` | Daily sweep (`/api/telegram-sweep`) report-only mode. Same fail-safe semantics — only the literal `false` kicks; anything else pings intended removals only. |
| `COUPON_SYNC_DRY_RUN` | Pepperstone coupon sync: quarterly subscribers carry both NAV21 + NAV30 (each product-restricted; the sync adds a missing partner), annual follows the tier with NAV70/NAV100. Same fail-safe semantics: only the literal `false` writes to Stripe; anything else pings what it would change. |
| `COUPON_SHORTFALL_REFUND_DRY_RUN` | Backstop for an immediate upgrade the portal charged before the right coupon was attached (pre-pair subscribers): credit note with `refund_amount` on the plan-change invoice, tagged `metadata.reason=coupon_tier_shortfall`. Same fail-safe semantics: only the literal `false` refunds; anything else pings the amount it would refund. Only acts after a live sync write that newly attached the applicable coupon, so it does nothing while `COUPON_SYNC_DRY_RUN` is on, and nothing once the pair is on. |
| `ANNUAL_LINK_SECRET` | Random 32+ char string that signs the annual-offer magic links (`/annual?t=`). Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Rotating it invalidates every link already sent. |

`/api/telegram-sweep` needs no new secret — it authenticates with the existing `CRON_SECRET` (Vercel's cron sends `Authorization: Bearer $CRON_SECRET`, same as the other cron endpoints).

If `TELEGRAM_BOT_TOKEN` is unset, or none of the five `TELEGRAM_CHAT_*` vars parse to a usable chat ID, instant Telegram group removal no-ops with a `console.warn` and the daily Python `scheduler.py` sweep remains the only remover. An empty `TELEGRAM_KICK_WHITELIST` also `console.warn`s — it is legal but means nobody at all is protected, and a missing var looks identical to a deliberately empty one.

Every run leaves a durable trace regardless of the ping: one `TELEGRAM_REMOVED ...` line in the Vercel logs and one `TELEGRAM_REMOVED` row on the **Status Log** tab (Detail prefixed `dry run — ` in dry-run), so a lost Telegram alert never makes a removal invisible.

## Stripe webhook setup

1. Go to [Stripe Dashboard > Developers > Webhooks](https://dashboard.stripe.com/webhooks)
2. Click **Add endpoint**
3. Set the endpoint URL to:
   ```
   https://rho-navigator.com/api/stripe-webhook
   ```
   (Since 2026-11-02 the site and every webhook live on `https://rho-navigator.com`. The old `rho-market-navigator.vercel.app` address 308-redirects every path, `/api/*` included, so nothing may be registered there any more.)
4. Under **Events to send**, select all five:
   - `checkout.session.completed`
   - `invoice.payment_succeeded`
   - `invoice.payment_failed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
5. Click **Add endpoint**
6. Copy the **Signing secret** (`whsec_...`) and add it as `STRIPE_WEBHOOK_SECRET` in Vercel

## Price ID mapping

Stripe price IDs are mapped to plan type strings in `lib/plans.ts`. Update `PRICE_TO_PLAN` whenever a price is added or replaced in Stripe.

`lib/plans.ts` also holds `PLAN_PRICE_SGD_QUARTERLY` — used to classify a plan change as UPGRADED / DOWNGRADED / PLAN_SWITCH. Keep this in sync with the live prices.

## Annual plan endpoint (`/api/annual-switch`)

Added for the October 2026 "annual, 2 months free" offer (offer window 10–30 Oct 2026 23:59 SGT). Not part of the Stripe webhook itself — this is the endpoint behind the signed magic link sent in the annual-offer emails.

| Method | Query/body | Does |
|---|---|---|
| `GET` | `?t=<token>` | Preview only. Verifies the token, loads the live subscription, and returns what would happen: plan, current price, annual price, amount due today (from Stripe's own invoice preview), new expiry. Nothing is written. |
| `POST` | `{ "t": "<token>" }` | Performs the switch: for an active subscription, resets the billing anchor to now and invoices immediately (`proration_behavior: "always_invoice"`, `payment_behavior: "error_if_incomplete"`) so the annual is paid before 1 Nov; for a trialing subscription, swaps the price only (`proration_behavior: "none"`) and leaves the trial end alone — Stripe collects the annual when the trial ends. Clears any scheduled cancellation either way. |

Both responses are JSON: `{ ok: true, mode, planType, planName, currentPrice, annualPrice, amountDueToday, newExpiry, grandfathered }` on success, or `{ ok: false, reason, detail? }` on refusal — `reason` is one of `offer_closed`, `invalid` (bad/expired token, email mismatch, unknown subscription), `already_annual`, `ineligible` (wrong status, a schedule attached, or an unrecognised price — each pings Joseph with the reason), or `payment_failed` (card declined on the POST; nothing changed). The token itself is signed, not stored — `GET /annual?t=` on the site (`web/src/pages/annual.astro`) calls this same endpoint to render the preview/confirm page.

The decision logic lives in `lib/annual-switch.ts` (unit-tested against a fake Stripe); this file is HTTP + the real Stripe client only. Once Stripe's own `customer.subscription.updated` event lands for the switch, the regular webhook's `ANNUAL_SWITCH` lifecycle path (see `CLAUDE.md`) is what writes the sheet, sends the confirmation email, and logs/pings — this endpoint touches none of that itself.

**Local testing:** same `vercel dev` + `stripe listen --forward-to localhost:3000/api/stripe-webhook` pair as below drives the webhook side; `/api/annual-switch` just needs `vercel dev` running and `ANNUAL_LINK_SECRET` set in `.env`/`.env.local` (same value the link was signed with). Mint a test link in a `tsx` one-liner or the Node REPL:
```bash
npx tsx -e "import('./lib/annual-link.js').then(m => console.log(m.annualLinkUrl('sub_...', 'test@example.com', process.env.ANNUAL_LINK_SECRET!, 'http://localhost:3000')))"
```
then open the printed `http://localhost:3000/annual?t=...` URL, or hit `GET`/`POST /api/annual-switch` directly with the token from it.

To actually send the offer emails (which carry real signed links): `npx tsx --env-file=.env scripts/annual-offer-send.mts --audience existing|trial --phase offer|reminder|lastcall [--to email] [--apply]` — dry-run by default, prints the recipient list and renders one sample; nothing goes out without `--apply`, and Joseph is the one who runs it.

## Local testing with Stripe CLI

1. Install the [Stripe CLI](https://stripe.com/docs/stripe-cli)

2. Log in:
   ```bash
   stripe login
   ```

3. Create a `.env.local` file with all the env vars above (use test-mode Stripe keys, test sheet ID, and a separate tab name).

4. Start the Vercel dev server:
   ```bash
   npx vercel dev
   ```

5. In a separate terminal, forward Stripe test events to the local server:
   ```bash
   stripe listen --forward-to localhost:3000/api/stripe-webhook
   ```
   Copy the webhook signing secret it prints and set it as `STRIPE_WEBHOOK_SECRET` in `.env.local`.

6. Trigger test events:
   ```bash
   stripe trigger checkout.session.completed
   stripe trigger invoice.payment_succeeded
   stripe trigger invoice.payment_failed
   stripe trigger customer.subscription.updated
   stripe trigger customer.subscription.deleted
   ```

## Deploying

Push to main — Vercel auto-deploys from the connected GitHub repo.

```bash
git add -A && git commit -m "Update Stripe webhook" && git push
```

Verify the endpoint is live:
```bash
curl -s -o /dev/null -w "%{http_code}" https://rho-navigator.com/api/stripe-webhook
# Returns 405 (Method Not Allowed) because it only accepts POST
```

## Migration history (Zapier → webhook — complete)

This webhook replaced the old Zapier automations in June 2026. The cutover ran as a shadow phase (Zapier on the old sheet, the webhook writing a test sheet in parallel with customer emails suppressed) and then a full switch: the webhook became the sole automation, the test sheet became the live `Subscribers` sheet, and the Zapier zaps were disabled. **Zapier is fully retired** — there is nothing left to migrate. Kept here only as context for why the code talks about price-ID maps holding both live and test IDs.

If you ever stand the test path back up (e.g. to test a new event), point `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `GOOGLE_SHEET_ID` / `GOOGLE_SHEET_TAB_NAME` at test-mode values via the local testing flow above, and add a test-mode webhook endpoint in the Stripe dashboard subscribing to the same five events.

## File structure

```
api/
  stripe-webhook.ts    — Vercel serverless function (POST /api/stripe-webhook)
lib/
  sheets.ts            — Google Sheets reads/writes (16-col schema)
  email.ts             — Onboarding, payment-failed, cancellation emails (Resend)
  telegram.ts          — Admin notifications via Telegram Bot API
  plans.ts             — Price-ID mapping, plan prices, display names, invite links
```
