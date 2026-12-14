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

/** The current subscriber row this registration matches by email or mobile, if any. */
export function findCurrentSubscriber(
  reg: Registration,
  rows: Pick<SheetRow, "email" | "mobileNumber" | "status" | "customerName">[]
): Pick<SheetRow, "email" | "mobileNumber" | "status" | "customerName"> | null {
  const email = reg.email.toLowerCase();
  const phone = phoneKey(reg.phone);
  for (const row of rows) {
    if (!CURRENT_STATUSES.has(row.status.trim().toUpperCase())) continue;
    if (email && row.email.trim().toLowerCase() === email) return row;
    if (phone && phoneKey(row.mobileNumber) === phone) return row;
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

  const subscriber = findCurrentSubscriber(reg, await deps.getSubscriberRows());
  const note = subscriber ? `YES (${subscriber.status})` : "";
  await deps.appendRow(cfg, registrationRow(reg, note));
  const count = existing.length + 1;

  const who = escapeHtml([reg.name, reg.phone, reg.telegram, reg.email].filter(Boolean).join(" · "));
  if (subscriber) {
    await deps.notify(
      `⚠️ <b>${cfg.title}: a current Navigator subscriber registered</b> (${count}/${cfg.seats})\n` +
        `${who}\nMatches sheet row: ${escapeHtml(subscriber.customerName || subscriber.email)} (${subscriber.status})\n` +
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
