// =============================================================================
// EVENT SEAT DEPOSITS (one-off Stripe payment links for physical events)
// =============================================================================
// Some events take a refundable seat deposit through a Stripe payment link
// instead of a Google Form (first one: the 2027 Market Outlook, Sat 9 Jan
// 2027, 30 SGD, PayNow only, capped at 70). These are one-off payments
// (session.mode = "payment"), so the subscription translator ignores them.
//
// When a deposit is paid, this module:
//   1. Appends a row to the event's registrations sheet (the old Forms view).
//   2. Checks the payer against the subscriber sheet. Current subscribers were
//      asked not to register, so a match is flagged and NOT emailed; Joseph
//      decides on the refund.
//   3. Emails everyone else a seat confirmation with the date and venue.
//   4. Pings Joseph with the running count.
//
// Stripe retries a webhook on any 5xx, so the sheet's Stripe session column is
// the idempotency key: a session already on the sheet is skipped.
//
// To add a future event: create the payment link, create the sheet (share it
// with the service account as editor, tab "Registrations", columns A–K as
// below), then add one entry to EVENTS.
// =============================================================================

import type Stripe from "stripe";
import type { SheetRow } from "./sheets.js";
import { escapeHtml } from "./html-escape.js";

export interface EventConfig {
  key: string;
  title: string; // e.g. "2027 Market Outlook"
  dateText: string; // "Saturday, 9 January 2027"
  timeText: string; // "2pm to 5pm"
  venue: string;
  cancelByText: string; // last day to cancel for a refund, e.g. "Saturday, 2 January"
  depositText: string; // "$30 SGD"
  seats: number;
  sheetId: string;
  tab: string;
  slug: string; // rho-navigator.com/<slug> opens the payment page, or the waitlist once full
  paymentUrl: string;
  waitlistUrl: string;
}

// Keyed by Stripe payment link id.
export const EVENTS: Record<string, EventConfig> = {
  plink_1UmUOXPApeZiCPK2TdTB1q0X: {
    key: "outlook-2027",
    title: "2027 Market Outlook",
    dateText: "Saturday, 9 January 2027",
    timeText: "2pm to 5pm",
    venue: "250 North Bridge Road, #06-00 Raffles City Tower, Singapore 179101",
    cancelByText: "Saturday, 2 January",
    depositText: "$30 SGD",
    seats: 70,
    sheetId: "1wsnl5_Ofx5rj9JYcgnihXhsKh7tR83PSVmDIS-r_mUI",
    tab: "Registrations",
    slug: "outlook",
    paymentUrl: "https://book.stripe.com/3cIeVf3yAdxF0bHecg4ow0o",
    waitlistUrl:
      "https://docs.google.com/forms/d/e/1FAIpQLSeLechBknjVmn2tW-AgKlevXbkTk0BW3brR40Qd-3sPsUn25g/viewform",
  },
};

export interface Registration {
  name: string;
  email: string;
  phone: string;
  telegram: string; // "@handle" or ""
  paidAtMs: number;
  sessionId: string;
  paymentIntentId: string;
}

/** The event this checkout session pays a deposit for, or null if it isn't one. */
export function eventForSession(session: Stripe.Checkout.Session): EventConfig | null {
  if (session.mode !== "payment") return null;
  const linkId =
    typeof session.payment_link === "string" ? session.payment_link : session.payment_link?.id;
  if (!linkId) return null;
  return EVENTS[linkId] ?? null;
}

function customField(session: Stripe.Checkout.Session, key: string): string {
  return session.custom_fields?.find((f) => f.key === key)?.text?.value?.trim() ?? "";
}

/** Normalise what people type into the Telegram box to "@handle". */
export function normaliseTelegram(raw: string): string {
  const handle = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^(www\.)?t(elegram)?\.me\//i, "")
    .replace(/^@+/, "")
    .trim();
  return handle ? `@${handle}` : "";
}

export function parseRegistration(session: Stripe.Checkout.Session): Registration {
  const email = (session.customer_details?.email || session.customer_email || "").trim();
  const name = customField(session, "fullname") || session.customer_details?.name || email;
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id ?? "";
  return {
    name,
    email,
    phone: session.customer_details?.phone ?? "",
    telegram: normaliseTelegram(customField(session, "telegram")),
    paidAtMs: session.created * 1000,
    sessionId: session.id,
    paymentIntentId,
  };
}

// Subscriber statuses that still have (or are about to have) access. Former
// subscribers (CANCELLED, TRIAL_CANCELLED) are welcome at the event.
const CURRENT_STATUSES = new Set([
  "ACTIVE",
  "PAYMENT_FAILED",
  "CANCELLATION_SCHEDULED",
  "TRIAL_ACTIVE",
  "TRIAL_CANCELLATION_SCHEDULED",
]);

/** Last 8 digits: a Singapore number with or without +65 matches either way. */
function phoneKey(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 8 ? digits.slice(-8) : "";
}

/**
 * Name words, lower-cased and sorted, so "Tan Ah Kow" and "AH KOW TAN" match.
 * Fewer than two words is too weak to match on, so it returns "".
 */
export function nameKey(name: string): string {
  const words = name.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  return words.length >= 2 ? words.sort().join(" ") : "";
}

type SubscriberRow = Pick<SheetRow, "email" | "mobileNumber" | "status" | "customerName">;

export interface SubscriberMatch {
  row: SubscriberRow;
  matchedOn: "email" | "mobile" | "name";
}

/**
 * The current subscriber this registration matches, if any. Email and mobile
 * are certain; a full-name match alone is a likely match (Joseph, 2026-12-14:
 * a matching name probably is a subscriber). Certain matches win over a name.
 */
export function findCurrentSubscriber(reg: Registration, rows: SubscriberRow[]): SubscriberMatch | null {
  const email = reg.email.toLowerCase();
  const phone = phoneKey(reg.phone);
  const name = nameKey(reg.name);
  let byName: SubscriberMatch | null = null;
  for (const row of rows) {
    if (!CURRENT_STATUSES.has(row.status.trim().toUpperCase())) continue;
    if (email && row.email.trim().toLowerCase() === email) return { row, matchedOn: "email" };
    if (phone && phoneKey(row.mobileNumber) === phone) return { row, matchedOn: "mobile" };
    if (!byName && name && nameKey(row.customerName) === name) byName = { row, matchedOn: "name" };
  }
  return byName;
}

/** Where rho-navigator.com/<slug> sends people: the payment page while seats are left. */
export function eventLinkTarget(
  link: { active: boolean; restrictions?: { completed_sessions?: { count: number; limit: number } } | null },
  cfg: EventConfig
): string {
  const done = link.restrictions?.completed_sessions;
  const full = !link.active || (done != null && done.count >= done.limit);
  return full ? cfg.waitlistUrl : cfg.paymentUrl;
}

export function eventBySlug(slug: string): { linkId: string; cfg: EventConfig } | null {
  for (const [linkId, cfg] of Object.entries(EVENTS)) {
    if (cfg.slug === slug) return { linkId, cfg };
  }
  return null;
}

/** "14 Dec 2026, 3:05 pm" in Singapore time. */
export function formatPaidAt(ms: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(ms));
}

/** Sheet row A–K, in the column order of the Registrations tab. */
export function registrationRow(reg: Registration, subscriberNote: string): (string | boolean)[] {
  return [
    formatPaidAt(reg.paidAtMs), // A Paid at (SGT)
    reg.name, // B Full name
    reg.phone, // C Mobile
    reg.email, // D Email
    reg.telegram, // E Telegram
    subscriberNote, // F Navigator subscriber?
    false, // G Attended (checkbox)
    "", // H Refunded
    "", // I Notes
    reg.sessionId, // J Stripe session
    reg.paymentIntentId, // K Payment intent
  ];
}

export interface DepositDeps {
  listSessionIds(cfg: EventConfig): Promise<string[]>;
  appendRow(cfg: EventConfig, row: (string | boolean)[]): Promise<void>;
  getSubscriberRows(): Promise<Pick<SheetRow, "email" | "mobileNumber" | "status" | "customerName">[]>;
  sendConfirmation(reg: Registration, cfg: EventConfig): Promise<void>;
  notify(message: string): Promise<void>;
}

export type DepositOutcome = "recorded" | "subscriber" | "duplicate" | "unpaid";

export async function handleEventDeposit(
  session: Stripe.Checkout.Session,
  cfg: EventConfig,
  deps: DepositDeps
): Promise<DepositOutcome> {
  // An async payment completes the session before the money arrives; the
  // checkout.session.async_payment_succeeded event brings it back here paid.
  if (session.payment_status !== "paid") return "unpaid";

  const reg = parseRegistration(session);
  const existing = await deps.listSessionIds(cfg);
  if (existing.includes(reg.sessionId)) return "duplicate";

  const match = findCurrentSubscriber(reg, await deps.getSubscriberRows());
  const subscriber = match?.row ?? null;
  const note = !match
    ? ""
    : match.matchedOn === "name"
      ? `LIKELY, same name (${match.row.status})`
      : `YES, same ${match.matchedOn} (${match.row.status})`;
  await deps.appendRow(cfg, registrationRow(reg, note));
  const count = existing.length + 1;

  const who = escapeHtml([reg.name, reg.phone, reg.telegram, reg.email].filter(Boolean).join(" · "));
  if (subscriber) {
    await deps.notify(
      `⚠️ <b>${cfg.title}: ${match!.matchedOn === "name" ? "probably" : "a current"} Navigator subscriber registered</b> (${count}/${cfg.seats})\n` +
        `${who}\nSame ${match!.matchedOn} as sheet row: ${escapeHtml(subscriber.customerName || subscriber.email)} ` +
        `(${escapeHtml(subscriber.email)}, ${subscriber.status})\n` +
        `No confirmation email sent. Refund the deposit if they shouldn't attend.`
    );
    return "subscriber";
  }

  // The row is saved, so a redelivery would stop at the duplicate guard: a
  // failed email must be reported, not thrown, or nobody would ever send it.
  let emailNote = "";
  try {
    await deps.sendConfirmation(reg, cfg);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emailNote = `\n❌ Confirmation email failed, send it by hand: ${escapeHtml(message)}`;
  }
  await deps.notify(`🎟 <b>${cfg.title} registration</b> (${count}/${cfg.seats})\n${who}${emailNote}`);
  return "recorded";
}
