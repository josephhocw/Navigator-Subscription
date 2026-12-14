import { Resend } from "resend";
import {
  getMarketLinks,
  getPlanDisplayName,
  parsePlanType,
  MAIN_CHANNEL_LINK,
  BILLING_PORTAL_LINK,
  EMAIL_LOGO_URL,
  MASTER_GUIDE_LINK,
  ATTACH_GUIDE_LINK,
  ATTACH_GUIDE_INDICATOR_LINK,
  PLACE_TRADE_LINK,
  TRADING_GUIDE_LINK,
  OPEN_PEPPERSTONE_GUIDE_LINK,
  PEPPERSTONE_SIGNUP_LINK,
  type MarketLink,
} from "./plans.js";
import { sgd } from "./annual-pricing.js";
import { escapeHtml } from "./html-escape.js";
import type { EventConfig, Registration } from "./event-deposit.js";

const resend = () => new Resend(process.env.RESEND_API_KEY!);

// --- Shared helpers ---

async function sendEmail(opts: {
  to: string;
  subject: string;
  html: string;
  text: string;
  // Override the default sender. Used by the win-back email, which sends from a
  // personal "From" name so Gmail treats it as personal mail (Primary tab) and
  // not a promotion. Defaults to FROM_EMAIL.
  from?: string;
}): Promise<void> {
  // The Resend SDK does NOT throw on API errors — it resolves with
  // { data, error }. Without this check a bad API key, an unverified domain,
  // or a rejected recipient would "succeed" silently and the email would
  // simply never arrive.
  const result = await resend().emails.send({
    from: opts.from ?? process.env.FROM_EMAIL!,
    to: opts.to,
    bcc: process.env.BCC_EMAIL,
    subject: opts.subject,
    html: opts.html,
    text: opts.text,
  });
  if (result.error) {
    throw new Error(
      `Resend rejected "${opts.subject}" to ${opts.to}: ${result.error.message}`
    );
  }
}

// =============================================================================
// BRAND SHELL + COMPONENTS
// =============================================================================
// The RHO Navigator email look (locked 2026-06-04, brand system §Surfaces):
// "Plain & warm; small logo mark + one blue accent button. Do NOT carry the
// dark hero into email bodies — light, readable email wins." Light card on a
// soft blue-grey, Plus Jakarta Sans (Arial fallback where webfonts are blocked),
// 16–17px body, high contrast — sized for a 50s–60s audience.

const FONT = "'Plus Jakarta Sans', Arial, Helvetica, sans-serif";
const INK = "#0c1a33"; // headings
const BODY_TEXT = "#38475f"; // body copy (AA on white)
const MUTED = "#5b6b82"; // captions / help text
const BLUE = "#1f6fff"; // primary accent
const WELL = "#f5f9ff"; // step / section wells
const WELL_BORDER = "#e2ebfa";
const INFO = "#eaf2ff"; // info-note tint
const CARD_BORDER = "#e6ecf6";

/** Full HTML document: page bg, the branded card (top strip + logo header),
 *  then the caller's content rows, closed off. Content rows own their own
 *  title, body sections, and footer (see footerRow / titleRow helpers). */
function emailShell(opts: {
  title: string;
  preheader?: string;
  contentRows: string;
}): string {
  const preheader = opts.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;height:0;width:0;">${opts.preheader}</div>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<title>${opts.title}</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap');
  a.btn:hover { filter:brightness(1.06); }
  @media (max-width:620px){ .em-pad { padding-left:22px !important; padding-right:22px !important; } }
</style>
</head>
<body style="margin:0; padding:0; background:#dde5f0; -webkit-font-smoothing:antialiased;">
${preheader}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#dde5f0;">
<tr><td align="center" style="padding:24px 12px 40px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px; width:100%; background:#ffffff; border-radius:16px; overflow:hidden; box-shadow:0 20px 60px -34px rgba(12,26,51,.55); border:1px solid ${CARD_BORDER};">
    <tr><td style="height:5px; background:linear-gradient(90deg,#1f6fff,#38bdf8); font-size:0; line-height:0;">&nbsp;</td></tr>
    <tr><td class="em-pad" align="center" style="padding:34px 40px 8px;">
      <img src="${EMAIL_LOGO_URL}" width="56" height="56" alt="RHO Navigator" style="display:block; border-radius:13px; margin:0 auto 14px;">
      <div style="font-family:${FONT}; font-size:15px; font-weight:800; letter-spacing:.3px; color:${INK};">RHO <span style="color:#8aa0c0;">NAVIGATOR</span></div>
    </td></tr>
${opts.contentRows}
  </table>
</td></tr>
</table>
</body>
</html>`;
}

/** Centred title + subtitle block, sits under the logo header. */
function titleRow(h1: string, subHtml: string): string {
  return `    <tr><td class="em-pad" align="center" style="padding:14px 44px 6px;">
      <h1 style="margin:0 0 12px; font-family:${FONT}; font-size:27px; font-weight:800; letter-spacing:-.5px; line-height:1.18; color:${INK};">${h1}</h1>
      <p style="margin:0; font-family:${FONT}; font-size:17px; line-height:1.6; color:${BODY_TEXT};">${subHtml}</p>
    </td></tr>`;
}

/** Numbered step well. `body` is raw HTML (paragraphs, buttons, notes). */
function stepBox(num: number, title: string, body: string, topPad = 16): string {
  return `    <tr><td class="em-pad" style="padding:${topPad}px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${WELL}; border:1px solid ${WELL_BORDER}; border-radius:14px;">
        <tr><td style="padding:22px 22px 24px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
            <td valign="middle" style="width:34px;"><div style="width:34px; height:34px; border-radius:999px; background:${BLUE}; color:#fff; font-family:${FONT}; font-size:16px; font-weight:800; text-align:center; line-height:34px;">${num}</div></td>
            <td valign="middle" style="padding-left:12px; font-family:${FONT}; font-size:19px; font-weight:700; color:${INK};">${title}</td>
          </tr></table>
          ${body}
        </td></tr>
      </table>
    </td></tr>`;
}

/** Plain light well without a number badge. */
function plainWell(body: string, topPad = 16): string {
  return `    <tr><td class="em-pad" style="padding:${topPad}px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${WELL}; border:1px solid ${WELL_BORDER}; border-radius:14px;">
        <tr><td style="padding:22px 22px 24px;">${body}</td></tr>
      </table>
    </td></tr>`;
}

type ButtonVariant = "primary" | "dark" | "outline";

function button(href: string, label: string, variant: ButtonVariant = "primary"): string {
  const base = `display:inline-block; text-decoration:none; font-family:${FONT}; font-weight:700; line-height:1; border-radius:999px;`;
  const styles: Record<ButtonVariant, string> = {
    primary: `${base} background:${BLUE}; color:#ffffff; font-size:16px; padding:15px 28px; box-shadow:0 12px 26px -14px rgba(31,111,255,.85);`,
    dark: `${base} background:#0f1c33; color:#ffffff; font-size:15px; padding:14px 22px;`,
    outline: `${base} background:#ffffff; color:${BLUE}; font-size:15px; padding:13px 24px; border:1.5px solid ${BLUE};`,
  };
  return `<a class="btn" href="${href}" target="_blank" style="${styles[variant]}">${label}</a>`;
}

/** Light-blue info note (username verification, small confirmations). */
function infoNote(html: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px; background:${INFO}; border-radius:10px;"><tr>
            <td style="padding:12px 14px; font-family:${FONT}; font-size:14px; line-height:1.5; color:#334867;">${html}</td>
          </tr></table>`;
}

/** Amber warning note (e.g. invalid TradingView username — action needed). */
function warnNote(html: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px; background:#fdf3e3; border-radius:10px;"><tr>
            <td style="padding:12px 14px; font-family:${FONT}; font-size:14px; line-height:1.55; color:#6b4a12;">${html}</td>
          </tr></table>`;
}

function para(html: string, mt = 14, mb = 0): string {
  return `<p style="margin:${mt}px 0 ${mb}px; font-family:${FONT}; font-size:16px; line-height:1.6; color:${BODY_TEXT};">${html}</p>`;
}

/** Standard footer row. `heading` optional (e.g. "Happy trading"). */
function footerRow(lines: string[], heading?: string): string {
  const head = heading
    ? `<p style="margin:0 0 8px; font-family:${FONT}; font-size:16px; font-weight:700; color:${INK};">${heading}</p>`
    : "";
  const body = lines
    .map(
      (l) =>
        `<p style="margin:0 0 4px; font-family:${FONT}; font-size:14px; line-height:1.6; color:${MUTED};">${l}</p>`
    )
    .join("\n      ");
  return `    <tr><td class="em-pad" align="center" style="padding:30px 40px 34px;">
      <div style="height:1px; background:#eef2f8; margin-bottom:22px;"></div>
      ${head}
      ${body}
      <p style="margin:12px 0 0; font-family:${FONT}; font-size:12px; color:#93a1b8;">RHO Navigator · Trading signals service</p>
    </td></tr>`;
}

const SUPPORT_LINE = `Need help? Message <a href="https://t.me/Joseph_Ho" style="color:${BLUE}; text-decoration:none; font-weight:700;">@Joseph_Ho</a> on Telegram.`;

// --- Free-trial welcome variant ---
// Trialists get NO Telegram door in the welcome email — the trial-group
// section was removed 2026-07-27; the announcement channel and signal groups
// are revealed only at conversion.
//
// Trial-end date shown. Both live cohorts are bulk-standardised to one shared
// moment by set_trial_end.py, so the email promises the cohort date rather than
// the subscriber's raw trial end:
//   - 25 July cohort (any non-partner trial) -> 9 Aug 2026, 11:59pm SGT
//   - DrWealth cohort (referralSource "drwealth", decided 2026-07-30)
//     -> 16 Aug 2026, 11:59pm SGT
// Each cohort has a cutoff so the hardcode self-expires: past it, the email
// falls back to the subscriber's own real trial end (billingEndDate).
// The DrWealth cutoff is 2 Aug, not 16 Aug, because the standardiser only ever
// EXTENDS a trial — a sign-up on/before 2 Aug has a natural 14-day end on/before
// 16 Aug and gets moved to 16 Aug; a later sign-up already ends after 16 Aug and
// keeps its own (longer) date, which is what its checkout screen promised.
const JULY25_TRIAL_END_DISPLAY = "9 August 2026, 11:59pm";
const JULY25_TRIAL_END_SHORT = "9 August";
const JULY25_COHORT_CUTOFF_MS = Date.UTC(2026, 7, 9, 15, 59); // 9 Aug 2026, 23:59 SGT
const DRWEALTH_TRIAL_END_DISPLAY = "16 August 2026, 11:59pm";
const DRWEALTH_TRIAL_END_SHORT = "16 August";
const DRWEALTH_COHORT_CUTOFF_MS = Date.UTC(2026, 7, 2, 15, 59); // 2 Aug 2026, 23:59 SGT
// DrWealth 27 Aug cohort (referralSource "drwealth-aug27") -> 6 Sep 2026,
// 11:59pm SGT. The cutoff IS the cohort target: the standardiser hard-sets, so
// every sign-up up to the deadline converts on 6 Sep; past it the hardcode
// self-expires and the email falls back to the subscriber's real trial end.
const DRWEALTH_AUG27_TRIAL_END_DISPLAY = "6 September 2026, 11:59pm";
const DRWEALTH_AUG27_TRIAL_END_SHORT = "6 September";
const DRWEALTH_AUG27_COHORT_CUTOFF_MS = Date.UTC(2026, 8, 6, 15, 59); // 6 Sep 2026, 23:59 SGT
// 5 Oct 2026 webinar cohort (referralSource "oct5") -> 18 Oct 2026, 11:59pm SGT.
// Same shape as the 27 Aug cohort: the cutoff is the target, the standardiser
// hard-sets every trial in the cohort to it, and the hardcode self-expires.
const OCT5_TRIAL_END_DISPLAY = "18 October 2026, 11:59pm";
const OCT5_TRIAL_END_SHORT = "18 October";
const OCT5_COHORT_CUTOFF_MS = Date.UTC(2026, 9, 18, 15, 59); // 18 Oct 2026, 23:59 SGT
// DrWealth 12 Nov 2026 cohort (referralSource "drwealth-nov12") -> 22 Nov 2026,
// 11:59pm SGT. Same shape as oct5: the cutoff is the target.
const DRWEALTH_NOV12_TRIAL_END_DISPLAY = "22 November 2026, 11:59pm";
const DRWEALTH_NOV12_TRIAL_END_SHORT = "22 November";
const DRWEALTH_NOV12_COHORT_CUTOFF_MS = Date.UTC(2026, 10, 22, 15, 59); // 22 Nov 2026, 23:59 SGT
// 14 Nov 2026 Navigator Preview cohort (referralSource "nov14") -> the same
// 22 Nov 2026, 11:59pm SGT end as the DrWealth 12 Nov cohort.
const NOV14_TRIAL_END_DISPLAY = "22 November 2026, 11:59pm";
const NOV14_TRIAL_END_SHORT = "22 November";
const NOV14_COHORT_CUTOFF_MS = Date.UTC(2026, 10, 22, 15, 59); // 22 Nov 2026, 23:59 SGT

// Contact routes shown when the TradingView username fails validation.
const WHATSAPP_JOSEPH_LINK = "https://wa.me/6582007039";
const TELEGRAM_JOSEPH_LINK = "https://t.me/Joseph_Ho";

// --- Onboarding email (new subscribers + reactivations) ---

export interface OnboardingEmailData {
  email: string;
  name: string;
  planType: string;
  tvUsername: string;
  telegramUsername: string;
  billingEndDate: string; // formatted display date
  // Free-trial checkout (subscription arrived in "trialing" status). Sends the
  // trial welcome variant: no Telegram buttons (channel + signal groups are
  // revealed at conversion), and trial-framed billing copy. Optional so older
  // callers compile.
  isTrial?: boolean;
  // The TradingView username failed validation at checkout (or was missing).
  // Swaps the attach step's access note for a "contact Joseph with the correct
  // username" warning — access can't be switched on until it's fixed.
  tvUsernameInvalid?: boolean;
  // Partner attribution from checkout (e.g. "drwealth-aug27"). Picks which
  // standardised trial-end date the email promises — DrWealth 27 Aug trialists
  // get 6 Sep; the earlier DrWealth (16 Aug) and 25 July (9 Aug) hardcodes have
  // self-expired, so those refs now fall back to the real trial end (see the
  // cohort constants).
  referralSource?: string | null;
}

export async function sendOnboardingEmail(
  data: OnboardingEmailData
): Promise<void> {
  const { email, name, planType, tvUsername, telegramUsername, billingEndDate } =
    data;
  const isTrial = data.isTrial === true;
  const tvInvalid = data.tvUsernameInvalid === true;
  const marketLinks = getMarketLinks(planType);
  const planName = getPlanDisplayName(planType);
  const telegramButtonsHtml = generateTelegramButtons(marketLinks);

  // Non-trial only — trialists get no Telegram section in the welcome email.
  const step1 =
    para("Start here. This is where the guides, updates and resources land.", 14, 18) +
    button(MAIN_CHANNEL_LINK, "Join the channel", "primary");

  const step2 =
    para("Tap each button to enter the live signal group for that market.", 14, 16) +
    telegramButtonsHtml +
    infoNote(
      `Our bot checks your Telegram username: <strong style="color:${BLUE};">${telegramUsername || "(not provided)"}</strong>`
    );

  const attachSteps = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff; border:1px solid ${WELL_BORDER}; border-radius:10px; margin-bottom:16px;"><tr><td style="padding:14px 16px;">
            <p style="margin:0 0 9px; font-family:${FONT}; font-size:15px; line-height:1.5; color:${BODY_TEXT};"><strong style="color:${BLUE};">1.</strong>&nbsp;&nbsp;Log in to TradingView and open your chart.</p>
            <p style="margin:0 0 9px; font-family:${FONT}; font-size:15px; line-height:1.5; color:${BODY_TEXT};"><strong style="color:${BLUE};">2.</strong>&nbsp;&nbsp;Click <strong style="color:${INK};">Indicators</strong>, then the <strong style="color:${INK};">Invite-Only</strong> tab.</p>
            <p style="margin:0; font-family:${FONT}; font-size:15px; line-height:1.5; color:${BODY_TEXT};"><strong style="color:${BLUE};">3.</strong>&nbsp;&nbsp;Left-click <strong style="color:${INK};">RHO Navigator</strong> once, and it's on your chart.</p>
          </td></tr></table>`;

  // On tvInvalid the warning LEADS the step — fixing the username comes before
  // anything else — and the attach steps follow as "once it's fixed". On the
  // normal path the access note trails the steps as before.
  const invalidWarning = warnNote(
    `${
      tvUsername
        ? `Your TradingView username (<strong>${tvUsername}</strong>) doesn't match any TradingView account, so we can't switch on your access yet.`
        : `We didn't get your TradingView username at checkout, so we can't switch on your access yet.`
    } WhatsApp Joseph at <a href="${WHATSAPP_JOSEPH_LINK}" style="color:#8a4b00; font-weight:700;">8200 7039</a> or message <a href="${TELEGRAM_JOSEPH_LINK}" style="color:#8a4b00; font-weight:700;">@Joseph_Ho</a> on Telegram with the correct username.`
  );

  // Trialists land on the guide's "Attach the indicator" section rather than the
  // top of the page — the sections above it are about picking a Pepperstone
  // chart, which a trialist hasn't got yet.
  const attachGuideHref = isTrial
    ? ATTACH_GUIDE_INDICATOR_LINK
    : ATTACH_GUIDE_LINK;

  const guideLine =
    `<p style="margin:0 0 16px; font-family:${FONT}; font-size:15px; line-height:1.55; color:${MUTED};">New to TradingView? The full walk-through with screenshots is worth a look.</p>` +
    button(attachGuideHref, "How to attach the Navigator", "outline");

  const step3 = tvInvalid
    ? invalidWarning +
      para(`Once it's fixed, here's how to add the Navigator to a chart:`, 16, 14) +
      attachSteps +
      guideLine
    : para(
        `Your access is switched on <strong style="color:${INK};">within a few minutes</strong> of signing up. Here's how to add the Navigator to a chart:`,
        14,
        14
      ) +
      attachSteps +
      guideLine +
      infoNote(
        `We switch it on for your TradingView username: <strong style="color:${BLUE};">${tvUsername || "(not provided)"}</strong>`
      );

  const step4 =
    para(
      "The signals make more sense once you know the tool behind them. Our guide walks you through every feature on the chart, how to trade with it, and how to read the signals. Don't skip the three core skills — that's the real groundwork.",
      14,
      18
    ) +
    button(MASTER_GUIDE_LINK, "Open the Master guide", "primary");

  const statusCell = isTrial
    ? `<td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${BLUE}; font-weight:700;">● Free trial</td>`
    : `<td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:#16a34a; font-weight:700;">● Active</td>`;
  const billingLabel = isTrial ? "First charge" : "Next billing";
  const isDrWealth = (data.referralSource ?? "") === "drwealth";
  const isDrWealthAug27 = (data.referralSource ?? "") === "drwealth-aug27";
  const isOct5 = (data.referralSource ?? "") === "oct5";
  const isDrWealthNov12 = (data.referralSource ?? "") === "drwealth-nov12";
  const isNov14 = (data.referralSource ?? "") === "nov14";
  const now = Date.now();
  const cohortDate = !isTrial
    ? null
    : isNov14
      ? now <= NOV14_COHORT_CUTOFF_MS
        ? { display: NOV14_TRIAL_END_DISPLAY, short: NOV14_TRIAL_END_SHORT }
        : null
    : isDrWealthNov12
      ? now <= DRWEALTH_NOV12_COHORT_CUTOFF_MS
        ? {
            display: DRWEALTH_NOV12_TRIAL_END_DISPLAY,
            short: DRWEALTH_NOV12_TRIAL_END_SHORT,
          }
        : null
    : isOct5
      ? now <= OCT5_COHORT_CUTOFF_MS
        ? { display: OCT5_TRIAL_END_DISPLAY, short: OCT5_TRIAL_END_SHORT }
        : null
    : isDrWealthAug27
      ? now <= DRWEALTH_AUG27_COHORT_CUTOFF_MS
        ? {
            display: DRWEALTH_AUG27_TRIAL_END_DISPLAY,
            short: DRWEALTH_AUG27_TRIAL_END_SHORT,
          }
        : null
      : isDrWealth
        ? now <= DRWEALTH_COHORT_CUTOFF_MS
          ? { display: DRWEALTH_TRIAL_END_DISPLAY, short: DRWEALTH_TRIAL_END_SHORT }
          : null
        : now <= JULY25_COHORT_CUTOFF_MS
          ? { display: JULY25_TRIAL_END_DISPLAY, short: JULY25_TRIAL_END_SHORT }
          : null;
  const billingValue = cohortDate ? cohortDate.display : billingEndDate;
  // Headline-friendly date: "12 August 2026" from "12 August 2026 15:03".
  const trialEndShort = cohortDate
    ? cohortDate.short
    : billingEndDate.split(" ").slice(0, 3).join(" ") || billingEndDate;
  const trialReassurance = isTrial
    ? `<p style="margin:14px 0 0; font-family:${FONT}; font-size:14px; line-height:1.55; color:${MUTED};">Nothing is charged before then. Cancel anytime — you keep the full trial and pay nothing at all.</p>`
    : "";

  const detailsRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${CARD_BORDER}; border-radius:14px;">
        <tr><td style="padding:22px 22px 24px;">
          <div style="font-family:${FONT}; font-size:15px; font-weight:800; letter-spacing:.3px; color:${INK}; margin-bottom:14px;">${isTrial ? "Your free trial" : "Your subscription"}</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Plan</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${planName}</td></tr>
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Status</td>${statusCell}</tr>
            <tr><td style="padding:7px 0;">${billingLabel}</td><td align="right" style="padding:7px 0; color:${INK}; font-weight:700;">${billingValue}</td></tr>
          </table>
          ${trialReassurance}
          <div style="margin-top:18px;">${button(BILLING_PORTAL_LINK, "Manage subscription", "outline")}</div>
        </td></tr>
      </table>
    </td></tr>`;

  const contentRows = isTrial
    ? [
        titleRow(
          "Your free trial has started",
          `Hi ${name}, your <strong style="color:${INK};">${planName}</strong> free trial is active until <strong style="color:${INK};">${trialEndShort}</strong>. Here's how to get set up.`
        ),
        stepBox(1, "Attach the Navigator to your charts", step3, 20),
        stepBox(2, "Get to know the Navigator", step4),
        detailsRow,
        footerRow([SUPPORT_LINE], "Happy trading"),
      ].join("\n")
    : [
        titleRow(
          "Welcome to RHO Navigator",
          `Hi ${name}, your <strong style="color:${INK};">${planName}</strong> subscription is now active. Here's how to get set up.`
        ),
        stepBox(1, "Join the announcement channel", step1, 20),
        stepBox(2, "Join your signal groups", step2),
        stepBox(3, "Attach the Navigator to your charts", step3),
        stepBox(4, "Get to know the Navigator", step4),
        detailsRow,
        footerRow([SUPPORT_LINE], "Happy trading"),
      ].join("\n");

  const html = emailShell({
    title: isTrial ? "Your RHO Navigator free trial" : "Welcome to RHO Navigator",
    preheader: isTrial
      ? `Your ${planName} free trial is active until ${trialEndShort} — here's how to get set up.`
      : "Your subscription is active — here's how to get set up.",
    contentRows,
  });

  // Text mirror of step3: warning first when the username is bad, access note
  // after the steps when it's fine.
  const attachTextSection = [
    tvInvalid
      ? `IMPORTANT: ${
          tvUsername
            ? `Your TradingView username (${tvUsername}) doesn't match any TradingView account, so we can't switch on your access yet.`
            : `We didn't get your TradingView username at checkout, so we can't switch on your access yet.`
        } WhatsApp Joseph at 8200 7039 (${WHATSAPP_JOSEPH_LINK}) or message @Joseph_Ho on Telegram (${TELEGRAM_JOSEPH_LINK}) with the correct username.\nOnce it's fixed, here's how to add the Navigator to a chart:`
      : `Your access is switched on within a few minutes of signing up. Then:`,
    `1. Log in to TradingView and open your chart.\n2. Click Indicators, then the Invite-Only tab.\n3. Left-click RHO Navigator once, and it's on your chart.\nFull walk-through: ${attachGuideHref}`,
    tvInvalid
      ? null
      : `We switch it on for your TradingView username: ${tvUsername || "(not provided)"}`,
  ]
    .filter(Boolean)
    .join("\n");

  const text = isTrial
    ? `Your RHO Navigator free trial has started

Hi ${name},
Your ${planName} free trial is active until ${trialEndShort}. Here's how to get set up.

STEP 1: Attach the Navigator to your charts
${attachTextSection}

STEP 2: Get to know the Navigator
Our guide covers every feature, how to trade with it, and how to read the signals. Don't skip the three core skills.
${MASTER_GUIDE_LINK}

Your free trial:
- Plan: ${planName}
- Status: Free trial
- First charge: ${billingValue}
- Nothing is charged before then. Cancel anytime — you keep the full trial and pay nothing at all.
- Manage: ${BILLING_PORTAL_LINK}

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`
    : `Welcome to RHO Navigator

Hi ${name},
Your ${planName} subscription is now active. Here's how to get set up.

STEP 1: Join the announcement channel (guides, updates, resources)
${MAIN_CHANNEL_LINK}

STEP 2: Join your signal groups
${marketLinks.map((m) => `- ${m.displayName}: ${m.url}`).join("\n")}
Our bot checks your Telegram username: ${telegramUsername || "(not provided)"}

STEP 3: Attach the Navigator to your charts
${attachTextSection}

STEP 4: Get to know the Navigator
Our guide covers every feature, how to trade with it, and how to read the signals. Don't skip the three core skills.
${MASTER_GUIDE_LINK}

Your subscription:
- Plan: ${planName}
- Status: Active
- Next billing: ${billingEndDate}
- Manage: ${BILLING_PORTAL_LINK}

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: isTrial
      ? `Your RHO Navigator free trial has started`
      : `Welcome to RHO Navigator - ${planName}`,
    html,
    text,
  });
}

// --- Onboarding follow-up email (day 3: Pepperstone + free TradingView) ---

export interface FollowupEmailData {
  email: string;
  name: string;
}

export async function sendFollowupEmail(data: FollowupEmailData): Promise<void> {
  const { email, name } = data;

  const valueWell = plainWell(
    para(
      `When you open a Pepperstone account through our link and place one trade, Pepperstone gives you 3 months of TradingView Premium free. That's about <strong style="color:${INK};">$297 SGD</strong> you don't pay. Premium lets you set far more alerts and run more charts, so the Navigator is easier to use day to day.`,
      0,
      0
    ),
    22
  );

  const stepRow = (n: number, html: string, last = false) =>
    `<tr>
          <td valign="top" style="width:34px; ${last ? "" : "padding-bottom:16px;"}"><div style="width:34px; height:34px; border-radius:999px; background:${BLUE}; color:#fff; font-family:${FONT}; font-size:16px; font-weight:800; text-align:center; line-height:34px;">${n}</div></td>
          <td valign="middle" style="padding:0 0 ${last ? "0" : "16px"} 14px; font-family:${FONT}; font-size:16px; line-height:1.55; color:${BODY_TEXT};">${html}</td>
        </tr>`;

  const stepsRow = `    <tr><td class="em-pad" style="padding:20px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        ${stepRow(
          1,
          `Open your Pepperstone account through <a href="${PEPPERSTONE_SIGNUP_LINK}" target="_blank" style="color:${BLUE}; text-decoration:underline; font-weight:700;">this link</a>. It has to be this one, otherwise Pepperstone won't know to give you the free months. Already have an account? <a href="${OPEN_PEPPERSTONE_GUIDE_LINK}" target="_blank" style="color:${BLUE}; text-decoration:underline; font-weight:700;">Here's how to link it to us</a> instead.`
        )}
        ${stepRow(2, "Fund it and make your first trade.")}
        ${stepRow(3, "Pepperstone emails you the coupon within a day. Apply it, and your Premium is on.", true)}
      </table>
    </td></tr>`;

  const guideRow = `    <tr><td class="em-pad" align="center" style="padding:24px 40px 0;">
      ${button(OPEN_PEPPERSTONE_GUIDE_LINK, "Follow the step-by-step guide", "primary")}
      ${para("Every screen with screenshots, from opening the account to claiming your Premium.", 14, 0)}
    </td></tr>`;

  const bonusRow = `    <tr><td class="em-pad" style="padding:22px 40px 0;">
      ${para("Trading through Pepperstone also gets you a lower price on your subscription, so you come out ahead on both.", 0, 0)}
    </td></tr>`;

  const ctaRow = `    <tr><td class="em-pad" align="center" style="padding:26px 40px 4px;">
      ${para("Ready to place your first trade? We'll walk you through it step by step, right up to claiming your 3 months of TradingView Premium.", 0, 18)}
      ${button(PLACE_TRADE_LINK, "See how to place a trade", "outline")}
    </td></tr>`;

  const tradingWell = plainWell(
    `<div style="font-family:${FONT}; font-size:19px; font-weight:700; color:${INK}; margin-bottom:12px;">New to this kind of trading?</div>` +
      para(
        "If terms like CFDs, lot size, leverage and margin are new to you, start here. Our trading guide explains how it all works, the fees to expect, and the platforms you can trade on.",
        0,
        18
      ) +
      button(TRADING_GUIDE_LINK, "Read the trading guide", "outline"),
    26
  );

  const contentRows = [
    titleRow(
      "Get 3 months of TradingView Premium, free",
      `Hi ${name}, here's something worth doing in your first week or two.`
    ),
    valueWell,
    stepsRow,
    guideRow,
    bonusRow,
    ctaRow,
    tradingWell,
    footerRow([
      `Stuck anywhere? Message <a href="https://t.me/Joseph_Ho" style="color:${BLUE}; text-decoration:none; font-weight:700;">@Joseph_Ho</a> on Telegram and I'll walk you through it.`,
    ]),
  ].join("\n");

  const html = emailShell({
    title: "Get 3 months of TradingView Premium, free",
    preheader: "Open Pepperstone, place one trade, and claim 3 months of TradingView Premium.",
    contentRows,
  });

  const text = `Get 3 months of TradingView Premium, free

Hi ${name},

Here's something worth doing in your first week or two.

When you open a Pepperstone account through our link and place one trade, Pepperstone gives you 3 months of TradingView Premium free — about $297 SGD you don't pay. Premium lets you set far more alerts and run more charts, so the Navigator is easier to use day to day.

Three steps:
1. Open your Pepperstone account through this link. It has to be this one, otherwise Pepperstone won't know to give you the free months:
${PEPPERSTONE_SIGNUP_LINK}
   Already have an account? Here's how to link it to us instead: ${OPEN_PEPPERSTONE_GUIDE_LINK}
2. Fund it and make your first trade.
3. Pepperstone emails you the coupon within a day. Apply it, and your Premium is on.

Follow the step-by-step guide — every screen with screenshots, from opening the account to claiming your Premium:
${OPEN_PEPPERSTONE_GUIDE_LINK}

Trading through Pepperstone also gets you a lower price on your subscription, so you come out ahead on both.

Ready to place your first trade? We'll walk you through it step by step:
${PLACE_TRADE_LINK}

New to this kind of trading? If CFDs, lot size, leverage and margin are new to you, start with the trading guide — how it works, the fees, and the platforms you can use:
${TRADING_GUIDE_LINK}

Stuck anywhere? Message @Joseph_Ho on Telegram and I'll walk you through it.
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Claim your 3 months of TradingView Premium`,
    html,
    text,
  });
}

// --- Payment failed email ---

export interface PaymentFailedEmailData {
  email: string;
  name: string;
  planType: string;
  attemptCount: number;
  nextAttemptDate?: string; // optional formatted date for next retry
}

export async function sendPaymentFailedEmail(
  data: PaymentFailedEmailData
): Promise<void> {
  const { email, name, planType, attemptCount, nextAttemptDate } = data;
  const planName = getPlanDisplayName(planType);
  const attemptLine =
    attemptCount > 1
      ? `This was attempt ${attemptCount}. Stripe will keep retrying for a few days.`
      : `Stripe will retry automatically over the next few days.`;
  const retryLine = nextAttemptDate ? `Next retry: ${nextAttemptDate}.` : "";

  const bodyRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para(`Your latest payment for the <strong style="color:${INK};">${planName}</strong> plan did not go through.`, 0, 12)}
      ${para(`${attemptLine} ${retryLine}`, 0, 12)}
      ${para("To avoid losing access, please update your card details now.", 0, 20)}
      <div align="center" style="text-align:center;">${button(BILLING_PORTAL_LINK, "Update payment method", "primary")}</div>
    </td></tr>`;

  const warnRow = plainWell(
    para(
      "If the retries all fail, your subscription will be cancelled and you will lose access to the Telegram groups and the indicator.",
      0,
      0
    ),
    18
  );

  const contentRows = [
    titleRow("Payment failed", `Hi ${name},`),
    bodyRow,
    warnRow,
    footerRow([SUPPORT_LINE]),
  ].join("\n");

  const html = emailShell({
    title: "Payment failed",
    preheader: "Your latest payment didn't go through — please update your card.",
    contentRows,
  });

  const text = `Payment failed

Hi ${name},

Your latest payment for the ${planName} plan did not go through.
${attemptLine} ${retryLine}

To avoid losing access, please update your card details now:
${BILLING_PORTAL_LINK}

If the retries all fail, your subscription will be cancelled and you will lose access to the Telegram groups and the indicator.

Need help? Message @Joseph_Ho on Telegram.
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Payment failed for your RHO Navigator subscription`,
    html,
    text,
  });
}

// --- Cancellation confirmation email ---

export interface CancellationEmailData {
  email: string;
  name: string;
  planType: string;
  accessEndDate: string; // formatted display date
}

export async function sendCancellationConfirmationEmail(
  data: CancellationEmailData
): Promise<void> {
  const { email, name, planType, accessEndDate } = data;
  const planName = getPlanDisplayName(planType);

  const bodyRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para(`We have received your cancellation request for the <strong style="color:${INK};">${planName}</strong> plan.`, 0, 12)}
      ${para(`Your subscription stays active until <strong style="color:${INK};">${accessEndDate}</strong>, and you can keep using everything as normal until then. After that date, these will stop:`, 0, 12)}
      <ul style="margin:0; padding-left:20px; font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">
        <li style="padding:4px 0;">Your access to the Navigator indicator on TradingView</li>
        <li style="padding:4px 0;">The weekly live webinar</li>
        <li style="padding:4px 0;">The Telegram signal groups</li>
      </ul>
    </td></tr>`;

  const undoWell = plainWell(
    `<div align="center" style="text-align:center;">
      <p style="margin:0 0 12px; font-family:${FONT}; font-size:15px; font-weight:700; color:${INK};">Changed your mind?</p>
      ${para(`You can undo the cancellation any time before ${accessEndDate} and keep your subscription running.`, 0, 16)}
      ${button(BILLING_PORTAL_LINK, "Undo cancellation", "primary")}
    </div>`,
    16
  );

  const rejoinRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para(`If you decide to come back later, just subscribe again at <a href="${SITE_URL}" style="color:${BLUE}; text-decoration:none; font-weight:700;">our website</a> and we'll set everything up for you again.`, 0, 0)}
    </td></tr>`;

  const contentRows = [
    titleRow("Your subscription is set to cancel", `Hi ${name},`),
    bodyRow,
    undoWell,
    rejoinRow,
    footerRow([SUPPORT_LINE]),
  ].join("\n");

  const html = emailShell({
    title: "Your subscription is set to cancel",
    preheader: `Your access continues until ${accessEndDate}. You can still undo this.`,
    contentRows,
  });

  const text = `Your subscription is set to cancel

Hi ${name},

We have received your cancellation request for the ${planName} plan.
Your subscription stays active until ${accessEndDate}, and you can keep using everything as normal until then. After that date, these will stop:

- Your access to the Navigator indicator on TradingView
- The weekly live webinar
- The Telegram signal groups

Changed your mind? You can undo the cancellation any time before ${accessEndDate} and keep your subscription running:
${BILLING_PORTAL_LINK}

If you decide to come back later, just subscribe again at ${SITE_URL} and we'll set everything up for you again.

Need help? Message @Joseph_Ho on Telegram.
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Your RHO Navigator subscription is set to cancel`,
    html,
    text,
  });
}

// --- Plan change email (upgrades, downgrades, switches) ---

export interface PlanChangeEmailData {
  email: string;
  name: string;
  oldPlanType: string;
  newPlanType: string;
  changeKind: "UPGRADED" | "DOWNGRADED" | "PLAN_SWITCH";
  telegramUsername: string;
  tvUsername: string;
  billingEndDate: string;
  // Still on (or just off) a free trial: signal groups were never revealed,
  // so there are no groups to tell them to leave.
  onTrial?: boolean;
}

function getGroupsToLeave(oldPlanType: string, newPlanType: string): MarketLink[] {
  const oldMarkets = getMarketLinks(oldPlanType);
  const { markets: newMarketCodes } = parsePlanType(newPlanType);
  const newMarketSet = new Set(newMarketCodes);
  return oldMarkets.filter((m) => !newMarketSet.has(m.code));
}

export async function sendPlanChangeEmail(
  data: PlanChangeEmailData
): Promise<void> {
  const {
    email, name, oldPlanType, newPlanType, changeKind,
    telegramUsername, tvUsername, billingEndDate,
  } = data;

  const oldPlanName = getPlanDisplayName(oldPlanType);
  const newPlanName = getPlanDisplayName(newPlanType);
  const marketLinks = getMarketLinks(newPlanType);
  const telegramButtonsHtml = generateTelegramButtons(marketLinks);
  const groupsToLeave =
    changeKind === "DOWNGRADED" && !data.onTrial
      ? getGroupsToLeave(oldPlanType, newPlanType)
      : [];

  const emailTitle =
    changeKind === "UPGRADED"
      ? "Your plan has been upgraded"
      : changeKind === "PLAN_SWITCH"
        ? "Your plan has been updated"
        : "Your plan has changed";

  const subject =
    changeKind === "UPGRADED"
      ? `Your RHO Navigator plan has been upgraded`
      : changeKind === "PLAN_SWITCH"
        ? `Your RHO Navigator plan has been updated`
        : `Your RHO Navigator plan has changed`;

  const step1 =
    para("These are the groups for your new plan.", 14, 16) +
    telegramButtonsHtml +
    infoNote(
      `Our bot checks your Telegram username: <strong style="color:${BLUE};">${telegramUsername || "(not provided)"}</strong>`
    );

  const leaveWell =
    groupsToLeave.length > 0
      ? plainWell(
          `<div style="font-family:${FONT}; font-size:17px; font-weight:700; color:${INK}; margin-bottom:10px;">Please leave these group(s)</div>` +
            para("Your new plan does not include access to the following groups. Please leave them at your convenience.", 0, 10) +
            `<ul style="margin:0; padding-left:20px; font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">${groupsToLeave.map((g) => `<li style="padding:4px 0;">${g.displayName}</li>`).join("")}</ul>`
        )
      : "";

  const step2 =
    para("We will update your access within 1 business day.", 14, 12) +
    infoNote(`Your TradingView username: <strong style="color:${BLUE};">${tvUsername || "(not provided)"}</strong>`);

  const detailsRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${CARD_BORDER}; border-radius:14px;">
        <tr><td style="padding:22px 22px 24px;">
          <div style="font-family:${FONT}; font-size:15px; font-weight:800; letter-spacing:.3px; color:${INK}; margin-bottom:14px;">Your subscription</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Plan</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${newPlanName}</td></tr>
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Status</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:#16a34a; font-weight:700;">● Active</td></tr>
            <tr><td style="padding:7px 0;">Next billing</td><td align="right" style="padding:7px 0; color:${INK}; font-weight:700;">${billingEndDate}</td></tr>
          </table>
          <div style="margin-top:18px;">${button(BILLING_PORTAL_LINK, "Manage subscription", "outline")}</div>
        </td></tr>
      </table>
    </td></tr>`;

  const contentRows = [
    titleRow(
      emailTitle,
      `Hi ${name}, your subscription has been updated from <strong style="color:${INK};">${oldPlanName}</strong> to <strong style="color:${INK};">${newPlanName}</strong>.`
    ),
    stepBox(1, "Join your signal group(s)", step1, 20),
    leaveWell,
    stepBox(2, "TradingView indicator access", step2),
    detailsRow,
    footerRow([SUPPORT_LINE], "Happy trading"),
  ]
    .filter(Boolean)
    .join("\n");

  const html = emailShell({ title: emailTitle, contentRows });

  const groupsToLeaveText =
    groupsToLeave.length > 0
      ? `\nPlease leave these groups (your new plan does not include them):\n${groupsToLeave.map((g) => `- ${g.displayName}`).join("\n")}\n`
      : "";

  const text = `${emailTitle}

Hi ${name},
Your subscription has been updated from ${oldPlanName} to ${newPlanName}.

STEP 1: Join your signal group(s)
${marketLinks.map((m) => `- ${m.displayName}: ${m.url}`).join("\n")}
Our bot checks your Telegram username: ${telegramUsername || "(not provided)"}
${groupsToLeaveText}
STEP 2: TradingView indicator access
We will update your access within 1 business day.
Your TradingView username: ${tvUsername || "(not provided)"}

Your subscription:
- Plan: ${newPlanName}
- Status: Active
- Next billing: ${billingEndDate}
- Manage: ${BILLING_PORTAL_LINK}

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({ to: email, subject, html, text });
}

// --- Downgrade scheduled email ---

export interface DowngradeScheduledEmailData {
  email: string;
  name: string;
  currentPlanType: string;
  pendingPlanType: string;
  effectiveDate: string; // formatted display date when the downgrade executes
  telegramUsername: string;
  tvUsername: string;
  // Still on a free trial: signal groups were never revealed, so there are
  // no groups to tell them to leave.
  onTrial?: boolean;
}

export async function sendDowngradeScheduledEmail(
  data: DowngradeScheduledEmailData
): Promise<void> {
  const { email, name, currentPlanType, pendingPlanType, effectiveDate, tvUsername } = data;

  const currentPlanName = getPlanDisplayName(currentPlanType);
  const pendingPlanName = getPlanDisplayName(pendingPlanType);
  const groupsToLeave = data.onTrial
    ? []
    : getGroupsToLeave(currentPlanType, pendingPlanType);

  const unchangedWell = plainWell(
    `<p style="margin:0 0 10px; font-family:${FONT}; font-size:15px; font-weight:700; color:${INK};">Your current plan is unchanged until ${effectiveDate}</p>` +
      para(`After that, your plan changes automatically to <strong style="color:${INK};">${pendingPlanName}</strong>. There is nothing you need to do right now.`, 0, 0),
    10
  );

  const leaveWell =
    groupsToLeave.length > 0
      ? plainWell(
          `<div style="font-family:${FONT}; font-size:17px; font-weight:700; color:${INK}; margin-bottom:10px;">Groups to leave on ${effectiveDate}</div>` +
            para(`Your new plan does not include these groups. You can leave them before ${effectiveDate}, or our bot will remove your access when the change takes effect.`, 0, 10) +
            `<ul style="margin:0; padding-left:20px; font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">${groupsToLeave.map((g) => `<li style="padding:4px 0;">${g.displayName}</li>`).join("")}</ul>`
        )
      : "";

  const tvWell = plainWell(
    `<div style="font-family:${FONT}; font-size:17px; font-weight:700; color:${INK}; margin-bottom:8px;">TradingView indicator access</div>` +
      para(`We will update your TradingView access on ${effectiveDate} when the change takes effect.`, 0, 0) +
      infoNote(`Your TradingView username: <strong style="color:${BLUE};">${tvUsername || "(not provided)"}</strong>`)
  );

  const undoWell = plainWell(
    `<div align="center" style="text-align:center;">
      <p style="margin:0 0 12px; font-family:${FONT}; font-size:15px; font-weight:700; color:${INK};">Changed your mind?</p>
      ${para(`You can reverse this any time before ${effectiveDate} from your billing portal.`, 0, 16)}
      ${button(BILLING_PORTAL_LINK, "Manage subscription", "primary")}
    </div>`
  );

  const contentRows = [
    titleRow(
      "Your plan change is scheduled",
      `Hi ${name}, we have received your request to change from <strong style="color:${INK};">${currentPlanName}</strong> to <strong style="color:${INK};">${pendingPlanName}</strong>.`
    ),
    unchangedWell,
    leaveWell,
    tvWell,
    undoWell,
    footerRow([SUPPORT_LINE], "Happy trading"),
  ]
    .filter(Boolean)
    .join("\n");

  const html = emailShell({ title: "Your plan change is scheduled", contentRows });

  const groupsToLeaveText =
    groupsToLeave.length > 0
      ? `\nGroups to leave on ${effectiveDate}:\n${groupsToLeave.map((g) => `- ${g.displayName}`).join("\n")}\n`
      : "";

  const text = `Your plan change is scheduled

Hi ${name},

We have received your request to change from ${currentPlanName} to ${pendingPlanName}.

Your current plan is unchanged until ${effectiveDate}. After that, your plan changes automatically to ${pendingPlanName}. There is nothing you need to do right now.
${groupsToLeaveText}
TradingView indicator access:
We will update your TradingView access on ${effectiveDate} when the change takes effect.
Your TradingView username: ${tvUsername || "(not provided)"}

Changed your mind? You can reverse this any time before ${effectiveDate}:
${BILLING_PORTAL_LINK}

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Your RHO Navigator plan change is scheduled`,
    html,
    text,
  });
}

// --- Subscription ended email (immediate/forced cancellation only) ---

export interface SubscriptionEndedEmailData {
  email: string;
  name: string;
  planType: string;
}

export async function sendSubscriptionEndedEmail(
  data: SubscriptionEndedEmailData
): Promise<void> {
  const { email, name, planType } = data;
  const planName = getPlanDisplayName(planType);

  const bodyRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para(`Your <strong style="color:${INK};">${planName}</strong> subscription has been cancelled and your access has now ended.`, 0, 12)}
      ${para("If you have any questions, feel free to reach out.", 0, 0)}
    </td></tr>`;

  const contentRows = [
    titleRow("Your subscription has ended", `Hi ${name},`),
    bodyRow,
    footerRow([SUPPORT_LINE], "Happy trading"),
  ].join("\n");

  const html = emailShell({ title: "Your subscription has ended", contentRows });

  const text = `Your subscription has ended

Hi ${name},

Your ${planName} subscription has been cancelled and your access has now ended.

If you have any questions, feel free to reach out.

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Your RHO Navigator subscription has ended`,
    html,
    text,
  });
}

// --- Cancellation undone email ---

export interface CancellationUndoneEmailData {
  email: string;
  name: string;
  planType: string;
}

export async function sendCancellationUndoneEmail(
  data: CancellationUndoneEmailData
): Promise<void> {
  const { email, name, planType } = data;
  const planName = getPlanDisplayName(planType);

  const bodyRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para("Just to confirm — your cancellation has been reversed and your subscription is still running.", 0, 12)}
      ${para(`You are still on the <strong style="color:${INK};">${planName}</strong> plan. Nothing else has changed.`, 0, 20)}
      <div align="center" style="text-align:center;">${button(BILLING_PORTAL_LINK, "Manage subscription", "outline")}</div>
    </td></tr>`;

  const contentRows = [
    titleRow("Your subscription is still active", `Hi ${name},`),
    bodyRow,
    footerRow([SUPPORT_LINE], "Happy trading"),
  ].join("\n");

  const html = emailShell({ title: "Your subscription is still active", contentRows });

  const text = `Your subscription is still active

Hi ${name},

Just to confirm — your cancellation has been reversed and your subscription is still running.

You are still on the ${planName} plan. Nothing else has changed.

Manage your subscription: ${BILLING_PORTAL_LINK}

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Your RHO Navigator subscription is still active`,
    html,
    text,
  });
}

// --- Downgrade undone email ---

export interface DowngradeUndoneEmailData {
  email: string;
  name: string;
  planType: string;
  pendingPlanType: string;
}

export async function sendDowngradeUndoneEmail(
  data: DowngradeUndoneEmailData
): Promise<void> {
  const { email, name, planType, pendingPlanType } = data;
  const planName = getPlanDisplayName(planType);
  const pendingPlanName = getPlanDisplayName(pendingPlanType);

  const bodyRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para(`Just to confirm — your scheduled change from the <strong style="color:${INK};">${planName}</strong> plan to the <strong style="color:${INK};">${pendingPlanName}</strong> plan has been cancelled. You will remain on the <strong style="color:${INK};">${planName}</strong> plan as before.`, 0, 12)}
      ${para("Your access to the Telegram groups and the indicator is unchanged.", 0, 20)}
      <div align="center" style="text-align:center;">${button(BILLING_PORTAL_LINK, "Manage subscription", "outline")}</div>
    </td></tr>`;

  const contentRows = [
    titleRow("Your scheduled plan change has been cancelled", `Hi ${name},`),
    bodyRow,
    footerRow([SUPPORT_LINE], "Happy trading"),
  ].join("\n");

  const html = emailShell({
    title: "Your scheduled plan change has been cancelled",
    contentRows,
  });

  const text = `Your scheduled plan change has been cancelled

Hi ${name},

Just to confirm — your scheduled change from the ${planName} plan to the ${pendingPlanName} plan has been cancelled. You will remain on the ${planName} plan as before.

Your access to the Telegram groups and the indicator is unchanged.

Manage your subscription: ${BILLING_PORTAL_LINK}

Happy trading!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `Your scheduled RHO Navigator plan change has been cancelled`,
    html,
    text,
  });
}

// --- Annual switch confirmation ---

export interface AnnualSwitchEmailData {
  email: string;
  name: string;
  planType: string;
  /** Annual price after any coupon, SGD. */
  annualPrice: number;
  /** What the card was charged today (annual minus the unused part of the
   *  current quarter), or null when nothing was charged (trialist). */
  chargedToday: number | null;
  /** Formatted SGT date the plan now runs to (trialists: the trial end). */
  newExpiry: string;
  onTrial: boolean;
}

export async function sendAnnualSwitchEmail(data: AnnualSwitchEmailData): Promise<void> {
  const { email, name, planType, annualPrice, chargedToday, newExpiry, onTrial } = data;
  const planName = getPlanDisplayName(planType);
  const title = "You're on the annual plan";
  const subject = "You're on the annual plan";

  const intro = onTrial
    ? `Hi ${name}, your <strong style="color:${INK};">${planName}</strong> trial will roll onto the annual plan when it ends on <strong style="color:${INK};">${newExpiry}</strong>. Nothing has been charged yet.`
    : `Hi ${name}, your <strong style="color:${INK};">${planName}</strong> plan is now paid for a full year, to <strong style="color:${INK};">${newExpiry}</strong>.`;

  const moneyRows = onTrial
    ? `<tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Charged on ${newExpiry}</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${sgd(annualPrice)}</td></tr>`
    : `${chargedToday === null ? "" : `<tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Charged today</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${sgd(chargedToday)}</td></tr>`}
       <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Annual price</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${sgd(annualPrice)}</td></tr>`;

  const detailsRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${CARD_BORDER}; border-radius:14px;">
        <tr><td style="padding:22px 22px 24px;">
          <div style="font-family:${FONT}; font-size:15px; font-weight:800; letter-spacing:.3px; color:${INK}; margin-bottom:14px;">Your subscription</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Plan</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${planName}</td></tr>
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Billing</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">Yearly</td></tr>
            ${moneyRows}
            <tr><td style="padding:7px 0;">${onTrial ? "Trial ends" : "Paid until"}</td><td align="right" style="padding:7px 0; color:${INK}; font-weight:700;">${newExpiry}</td></tr>
          </table>
          <div style="margin-top:18px;">${button(BILLING_PORTAL_LINK, "Manage subscription", "outline")}</div>
        </td></tr>
      </table>
    </td></tr>`;

  // Trialists have no signal groups yet (they open at conversion), so the
  // trial note must not promise they "stay as they are".
  const noteText = onTrial
    ? "Your trial carries on as normal. When it ends, you move onto the annual plan and the signal groups open up with it. If you change your mind before the trial ends, cancel in 2 taps from any of our emails and nothing is charged."
    : "Your signal groups, webinars and indicator access stay exactly as they are. The unused part of your current quarter has been credited against today's charge, so the amount on your card is lower than the annual price.";

  const contentRows = [
    titleRow(title, intro),
    plainWell(para(noteText, 0, 0)),
    detailsRow,
    footerRow([SUPPORT_LINE], "Thank you for staying with us"),
  ].join("\n");

  const html = emailShell({ title, contentRows });

  const text = `${title}

Hi ${name},
${onTrial
    ? `Your ${planName} trial will roll onto the annual plan when it ends on ${newExpiry}. Nothing has been charged yet.`
    : `Your ${planName} plan is now paid for a full year, to ${newExpiry}.`}

${noteText}

Your subscription:
- Plan: ${planName}
- Billing: Yearly
${onTrial ? `- Charged on ${newExpiry}: ${sgd(annualPrice)}` : `${chargedToday === null ? "" : `- Charged today: ${sgd(chargedToday)}\n`}- Annual price: ${sgd(annualPrice)}`}
- ${onTrial ? "Trial ends" : "Paid until"}: ${newExpiry}
- Manage: ${BILLING_PORTAL_LINK}

Thank you for staying with us.
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({ to: email, subject, html, text });
}

// --- Trial converted → official subscriber welcome ---
// Fires when a 25 July trialist's card is charged on 9 Aug — whether they did
// nothing (stayed on All Markets) or downgraded to a smaller plan. The trial
// deliberately withheld the main channel + signal groups (learn-first); this is
// the moment those doors open. No setup steps: the indicator is already on
// their charts from the trial, so this welcomes them and hands over the groups.

export interface TrialConvertedEmailData {
  email: string;
  name: string;
  planType: string;
  billingEndDate: string; // next billing date, formatted
  telegramUsername: string;
}

export async function sendTrialConvertedWelcomeEmail(
  data: TrialConvertedEmailData
): Promise<void> {
  const { email, name, planType, billingEndDate, telegramUsername } = data;
  const planName = getPlanDisplayName(planType);
  const marketLinks = getMarketLinks(planType);
  const telegramButtonsHtml = generateTelegramButtons(marketLinks);

  const step1 =
    para(
      "This is where the webinar links and weekly updates go out to every subscriber. We kept it back during your trial, and now it's yours.",
      14,
      18
    ) + button(MAIN_CHANNEL_LINK, "Join the channel", "primary");

  const step2 =
    para("These are the live signal groups for your plan. Tap each one to join.", 14, 16) +
    telegramButtonsHtml +
    infoNote(
      `Our bot checks your Telegram username: <strong style="color:${BLUE};">${telegramUsername || "(not provided)"}</strong>`
    );

  const carryOverWell = plainWell(
    para(
      "Your indicator access carries over as it is, so there's nothing to reinstall. Your charts stay exactly as you left them.",
      0,
      0
    ),
    16
  );

  const detailsRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${CARD_BORDER}; border-radius:14px;">
        <tr><td style="padding:22px 22px 24px;">
          <div style="font-family:${FONT}; font-size:15px; font-weight:800; letter-spacing:.3px; color:${INK}; margin-bottom:14px;">Your subscription</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT}; font-size:15px; color:${BODY_TEXT};">
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Plan</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:${INK}; font-weight:700;">${planName}</td></tr>
            <tr><td style="padding:7px 0; border-bottom:1px solid #eef2f8;">Status</td><td align="right" style="padding:7px 0; border-bottom:1px solid #eef2f8; color:#16a34a; font-weight:700;">● Active</td></tr>
            <tr><td style="padding:7px 0;">Next billing</td><td align="right" style="padding:7px 0; color:${INK}; font-weight:700;">${billingEndDate}</td></tr>
          </table>
          <div style="margin-top:18px;">${button(BILLING_PORTAL_LINK, "Manage subscription", "outline")}</div>
        </td></tr>
      </table>
    </td></tr>`;

  const contentRows = [
    titleRow(
      "You're officially in",
      `Hi ${name}, your free trial has ended and your <strong style="color:${INK};">${planName}</strong> subscription is now live. Two things just opened up for you.`
    ),
    stepBox(1, "Join the main subscriber channel", step1, 20),
    stepBox(2, "Join your signal groups", step2),
    carryOverWell,
    detailsRow,
    footerRow([SUPPORT_LINE], "Welcome aboard"),
  ].join("\n");

  const html = emailShell({
    title: "You're now a full RHO Navigator subscriber",
    preheader:
      "Your trial has ended and your subscription is live — here are your channel and signal groups.",
    contentRows,
  });

  const text = `You're officially in

Hi ${name},
Your free trial has ended and your ${planName} subscription is now live. Two things just opened up for you.

STEP 1: Join the main subscriber channel
This is where the webinar links and weekly updates go out to every subscriber. We kept it back during your trial, and now it's yours.
${MAIN_CHANNEL_LINK}

STEP 2: Join your signal groups
These are the live signal groups for your plan:
${marketLinks.map((m) => `- ${m.displayName}: ${m.url}`).join("\n")}
Our bot checks your Telegram username: ${telegramUsername || "(not provided)"}

Your indicator access carries over as it is, so there's nothing to reinstall. Your charts stay exactly as you left them.

Your subscription:
- Plan: ${planName}
- Status: Active
- Next billing: ${billingEndDate}
- Manage: ${BILLING_PORTAL_LINK}

Welcome aboard!
Need help? Message @Joseph_Ho on Telegram
RHO Navigator · Trading signals service`;

  await sendEmail({
    to: email,
    subject: `You're now a full RHO Navigator subscriber`,
    html,
    text,
  });
}

// --- Trial ended → win-back ---
// Fires when a trialist who cancelled during the trial reaches trial end (no
// charge taken). Deliberately NOT built with the branded emailShell: it's a
// plain, personal note from Joseph so Gmail files it in Primary rather than the
// Promotions tab (a glossy template + big button + money copy reads as a promo,
// and most people never check Promotions). Keep it plain: no logo, no CTA
// button, one text link, a personal "From" name, and no dollar-figure pitch.

const SITE_URL = "https://rho-navigator.com/";
// Personal sender so Gmail treats the win-back as person-to-person mail.
const PERSONAL_FROM = "Joseph from RHO Navigator <rho_navigator@robinhosmartrade.com>";

export interface TrialEndedWinbackEmailData {
  email: string;
  name: string;
  planType: string;
}

export async function sendTrialEndedWinbackEmail(
  data: TrialEndedWinbackEmailData
): Promise<void> {
  const { email, name, planType } = data;
  const planName = getPlanDisplayName(planType);

  const p = (html: string, mb = 15) =>
    `<p style="margin:0 0 ${mb}px;">${html}</p>`;

  const html = `<div style="font-family:Arial,Helvetica,sans-serif; font-size:16px; line-height:1.6; color:#222222; max-width:560px;">
${p(`Hi ${name},`)}
${p(`Your two-week ${planName} trial wrapped up last night, and as promised, we didn't charge you anything.`)}
${p("Your access to the Navigator and the trial group has now stopped.")}
${p("If it wasn't the right fit this time, that's completely fine. The trial was there so you could try it properly with your own charts, and you did.")}
${p(`If you'd like to come back, you can start again here:<br><a href="${SITE_URL}" style="color:#1a56db;">${SITE_URL}</a>`)}
${p("One thing worth mentioning: trading through Pepperstone brings the subscription price down. I'm happy to explain how if you reply.")}
${p("And if something put you off, whether it was the price, a market you don't trade, or something we didn't explain well, just reply and let me know. I read every reply, and I'd rather sort it out than lose you over something small.")}
${p("Thanks for giving it a go.")}
${p("Joseph<br>RHO Navigator", 0)}
</div>`;

  const text = `Hi ${name},

Your two-week ${planName} trial wrapped up last night, and as promised, we didn't charge you anything.

Your access to the Navigator and the trial group has now stopped.

If it wasn't the right fit this time, that's completely fine. The trial was there so you could try it properly with your own charts, and you did.

If you'd like to come back, you can start again here:
${SITE_URL}

One thing worth mentioning: trading through Pepperstone brings the subscription price down. I'm happy to explain how if you reply.

And if something put you off, whether it was the price, a market you don't trade, or something we didn't explain well, just reply and let me know. I read every reply, and I'd rather sort it out than lose you over something small.

Thanks for giving it a go.

Joseph
RHO Navigator`;

  await sendEmail({
    to: email,
    subject: `Your RHO Navigator trial`,
    html,
    text,
    from: PERSONAL_FROM,
  });
}

// --- Telegram button HTML generator (used by onboarding + plan-change emails) ---

// Lay the market pills out on a 2-up grid: two equal-width buttons per row,
// filling top-down. An odd final button (the 1- and 3-market plans — every combo
// adds SG, so counts are 1, 3 or 4) spans the full width so the block always
// reads as an intentional block, never a ragged column. Each pill is display:block
// and fills its cell, so widths are uniform regardless of label length — which the
// old inline-block pills weren't. Table-based for email-client support; 6px column
// gutter, 10px row gap. Kept dark per the brand's email rule (one blue accent
// button only; these secondary group links stay dark).
function generateTelegramButtons(markets: MarketLink[]): string {
  const pill = (m: MarketLink): string =>
    `<a class="btn" href="${m.url}" target="_blank" style="display:block; text-align:center; text-decoration:none; font-family:${FONT}; font-weight:700; font-size:15px; line-height:1.25; color:#ffffff; background:#0f1c33; border-radius:999px; padding:14px 12px;">Join ${m.displayName}</a>`;

  const rows: string[] = [];
  for (let i = 0; i < markets.length; i += 2) {
    const left = markets[i];
    const right = markets[i + 1];
    if (right) {
      rows.push(
        `<tr>
            <td width="50%" valign="top" style="padding:0 6px 10px 0;">${pill(left)}</td>
            <td width="50%" valign="top" style="padding:0 0 10px 6px;">${pill(right)}</td>
          </tr>`
      );
    } else {
      rows.push(
        `<tr><td colspan="2" valign="top" style="padding:0 0 10px 0;">${pill(left)}</td></tr>`
      );
    }
  }

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:4px;"><tbody>${rows.join("")}</tbody></table>`;
}

// --- Annual offer (existing subscribers + trial cohort; Joseph sends via script) ---
// Built like the win-back note, not the branded shell: personal From, no logo,
// no button, one text link, neutral subject. The first glossy version landed in
// Gmail Promotions (2026-10-05) and most people never open that tab.

export interface AnnualOfferEmailData {
  email: string;
  name: string;
  planType: string;
  /** What they pay per quarter today (0 for a trialist). */
  currentPrice: number;
  /** The annual price for their tier, SGD. */
  annualPrice: number;
  link: string;
  grandfathered: boolean;
  audience: "existing" | "trial";
  phase: "offer" | "reminder" | "lastcall";
  /** Trial end, formatted, for the trial audience. */
  trialEnd?: string;
}

export async function sendAnnualOfferEmail(data: AnnualOfferEmailData): Promise<void> {
  const { email, name, planType, currentPrice, annualPrice, link, grandfathered, audience, phase, trialEnd } = data;
  const planName = getPlanDisplayName(planType);
  const isTrial = audience === "trial";
  const trialLastCall = isTrial && phase === "lastcall";

  // Subjects read like a note about the reader's own account, not a promotion.
  // No "free", "offer", "lock in" or "reminder:" prefixes — those are the words
  // Gmail's Promotions filter keys on (the first send of the glossy version
  // landed in Promotions on 2026-10-05).
  const subject = trialLastCall
    ? "Your Navigator trial ends tomorrow night"
    : phase === "lastcall"
      ? "Your Navigator plan: the annual option closes tomorrow night"
      : phase === "reminder"
        ? "Your Navigator plan: the annual option closes on 30 October"
        : isTrial
          ? "Your Navigator trial: an annual option before it ends"
          : "Your Navigator plan: an annual option before 30 October";

  const lead = trialLastCall
    ? `A last reminder. Your free trial ends tomorrow night, ${trialEnd ?? ""}. If you'd like the annual plan, please choose it before then. Once the trial ends, you stay on quarterly.`
    : phase === "lastcall"
      ? "A last reminder: the annual plan closes tomorrow night, 30 October, at 11:59pm."
      : phase === "reminder"
        ? "A quick reminder about the annual plan I wrote to you about earlier this month."
        : isTrial
          ? `Your free trial runs to ${trialEnd ?? ""}. Before it ends, you can choose the annual plan instead of quarterly.`
          : "A quick note about your Navigator subscription.";

  const b = (s: string) => `<strong>${s}</strong>`;
  const why = (bold: (s: string) => string) =>
    `TradingView is changing how indicators like the Navigator are sold from 1 November. Anything paid for before then is honoured in full, so for October only we are opening an annual plan: ${bold("12 months for the price of 10")}.`;

  // Three short facts, so the numbers can be read at a glance.
  const facts = (bold: (s: string) => string): string[] =>
    isTrial
      ? [
          `Trial ends: ${trialEnd ?? ""}`,
          `Annual: ${bold(`${sgd(annualPrice)} for 12 months`)}, ${planName}, plan and price fixed for the year`,
          `Charged: once, on the day your trial ends. Nothing now.`,
        ]
      : [
          `Now: ${planName}, ${sgd(currentPrice)} every 3 months`,
          `Annual: ${bold(`${sgd(annualPrice)} for 12 months`)}, plan and price fixed for the year`,
          `Open until: ${bold("30 October, 11:59pm")}`,
        ];

  const how = isTrial
    ? `Nothing is charged now. On the day your trial ends, your card is charged ${sgd(annualPrice)} once instead of the quarterly amount, and you are set for the year.`
    : `We credit the unused part of your current quarter, so you pay less than ${sgd(annualPrice)} today, and your 12 months start today.${grandfathered ? " Your current price is locked in for the year." : ""}`;

  const closing = "If you'd rather stay quarterly, you don't need to do anything. Questions? Reply to this email or message me on Telegram, @Joseph_Ho.";

  const p = (html: string, mb = 16) => `<p style="margin:0 0 ${mb}px;">${html}</p>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif; font-size:16px; line-height:1.55; color:#222222; max-width:560px;">
${p(`Hi ${name},`)}
${p(lead)}
${p(why(b))}
<ul style="margin:0 0 16px; padding-left:22px;">
${facts(b).map((f) => `  <li style="margin:0 0 6px;">${f}</li>`).join("\n")}
</ul>
${p(`To switch, open your link, check the numbers and confirm:<br><a href="${link}" style="color:#1a56db; font-weight:700;">Open my annual switch page</a>`)}
${p(how)}
${p(closing)}
${p("Joseph<br>RHO Navigator", 0)}
</div>`;

  const plain = (s: string) => s;
  const text = `Hi ${name},

${lead}

${why(plain)}

${facts(plain).map((f) => `- ${f}`).join("\n")}

To switch, open your link, check the numbers and confirm:
${link}

${how}

${closing}

Joseph
RHO Navigator`;

  await sendEmail({ to: email, subject, html, text, from: PERSONAL_FROM });
}

// --- Event seat deposit confirmation (lib/event-deposit.ts) ---
//
// Sent when someone pays an event's refundable seat deposit through its
// payment link. The event details come from the EVENTS config, so a future
// event needs no change here.

export async function sendEventDepositEmail(reg: Registration, cfg: EventConfig): Promise<void> {
  const name = escapeHtml(reg.name);
  const detailRow = (label: string, value: string) =>
    `<p style="margin:0 0 10px; font-family:${FONT}; font-size:17px; line-height:1.5; color:${BODY_TEXT};"><strong style="color:${INK};">${label}:</strong> ${value}</p>`;

  const details = [
    detailRow("Date", cfg.dateText),
    detailRow("Time", cfg.timeText),
    detailRow("Venue", cfg.venue),
  ].join("\n");

  const bodyRow = `    <tr><td class="em-pad" style="padding:16px 40px 0;">
      ${para(`Thanks for registering for Robin's ${cfg.title}. Your seat is saved.`, 0, 0)}
    </td></tr>
${plainWell(details)}
    <tr><td class="em-pad" style="padding:20px 40px 0;">
      ${para(`Your ${cfg.depositText} deposit comes back to you in full after you attend. It goes back to the PayNow account you paid from.`, 0, 12)}
      ${para(`Can't make it? WhatsApp Joseph at <a href="${WHATSAPP_JOSEPH_LINK}" style="color:${BLUE}; font-weight:700; text-decoration:none;">8200 7039</a> or message <a href="${TELEGRAM_JOSEPH_LINK}" style="color:${BLUE}; font-weight:700; text-decoration:none;">@Joseph_Ho</a> on Telegram by ${cfg.cancelByText}, and we'll refund you too.`, 0, 0)}
    </td></tr>`;

  const contentRows = [
    titleRow("Your seat is confirmed", `Hi ${name},`),
    bodyRow,
    footerRow([SUPPORT_LINE], "See you there"),
  ].join("\n");

  const html = emailShell({
    title: "Your seat is confirmed",
    preheader: `${cfg.title}: ${cfg.dateText}, ${cfg.timeText}`,
    contentRows,
  });

  const text = `Your seat is confirmed

Hi ${reg.name},

Thanks for registering for Robin's ${cfg.title}. Your seat is saved.

Date: ${cfg.dateText}
Time: ${cfg.timeText}
Venue: ${cfg.venue}

Your ${cfg.depositText} deposit comes back to you in full after you attend. It goes back to the PayNow account you paid from.

Can't make it? WhatsApp Joseph at 8200 7039 (${WHATSAPP_JOSEPH_LINK}) or message @Joseph_Ho on Telegram (${TELEGRAM_JOSEPH_LINK}) by ${cfg.cancelByText}, and we'll refund you too.

See you there!
Need help? Message @Joseph_Ho on Telegram`;

  await sendEmail({
    to: reg.email,
    subject: `Your seat is confirmed: ${cfg.title}, ${cfg.dateText}`,
    html,
    text,
    from: PERSONAL_FROM,
  });
}
