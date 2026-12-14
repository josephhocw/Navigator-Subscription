// =============================================================================
// EVENT SEAT DEPOSIT TESTS
// =============================================================================
// A paid deposit on an event payment link becomes one registrations-sheet row,
// one confirmation email and one admin ping. Current subscribers are flagged
// instead of emailed, Stripe redeliveries are skipped, and an unpaid
// (async) completion waits for its async_payment_succeeded event.
// =============================================================================

import { describe, test, expect } from "vitest";
import type Stripe from "stripe";
import {
  EVENTS,
  eventForSession,
  findCurrentSubscriber,
  eventLinkTarget,
  eventBySlug,
  handleEventDeposit,
  normaliseTelegram,
  parseRegistration,
  type DepositDeps,
  type EventConfig,
} from "./event-deposit.js";

const LINK = "plink_1UmUOXPApeZiCPK2TdTB1q0X";
const CFG = EVENTS[LINK] as EventConfig;

function session(over: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
  return {
    id: "cs_live_abc",
    mode: "payment",
    payment_link: LINK,
    payment_status: "paid",
    payment_intent: "pi_123",
    created: 1797000000,
    customer_email: null,
    customer_details: { email: "Tan@Example.com", phone: "+6591234567", name: null },
    custom_fields: [
      { key: "fullname", type: "text", text: { value: " Tan Ah Kow " } },
      { key: "telegram", type: "text", text: { value: "https://t.me/tanahkow" } },
    ],
    ...over,
  } as unknown as Stripe.Checkout.Session;
}

function fakeDeps(opts: { sessionIds?: string[]; subscribers?: any[]; emailFails?: boolean } = {}) {
  const rows: (string | boolean)[][] = [];
  const emails: string[] = [];
  const pings: string[] = [];
  const deps: DepositDeps = {
    listSessionIds: async () => opts.sessionIds ?? [],
    appendRow: async (_cfg, row) => {
      rows.push(row);
    },
    getSubscriberRows: async () => opts.subscribers ?? [],
    sendConfirmation: async (reg) => {
      if (opts.emailFails) throw new Error("Resend down");
      emails.push(reg.email);
    },
    notify: async (m) => {
      pings.push(m);
    },
  };
  return { deps, rows, emails, pings };
}

describe("eventForSession", () => {
  test("matches a paid-mode session on a configured payment link", () => {
    expect(eventForSession(session())?.key).toBe("outlook-2027");
  });
  test("ignores subscription checkouts and other links", () => {
    expect(eventForSession(session({ mode: "subscription" }))).toBeNull();
    expect(eventForSession(session({ payment_link: "plink_other" }))).toBeNull();
    expect(eventForSession(session({ payment_link: null }))).toBeNull();
  });
});

describe("parseRegistration", () => {
  test("reads the custom fields and Stripe's contact details", () => {
    const reg = parseRegistration(session());
    expect(reg).toMatchObject({
      name: "Tan Ah Kow",
      email: "Tan@Example.com",
      phone: "+6591234567",
      telegram: "@tanahkow",
      sessionId: "cs_live_abc",
      paymentIntentId: "pi_123",
    });
  });
});

describe("normaliseTelegram", () => {
  test.each([
    ["@tanahkow", "@tanahkow"],
    ["tanahkow", "@tanahkow"],
    ["t.me/tanahkow", "@tanahkow"],
    ["https://telegram.me/tanahkow", "@tanahkow"],
    ["  ", ""],
  ])("%s -> %s", (input, out) => expect(normaliseTelegram(input)).toBe(out));
});

describe("findCurrentSubscriber", () => {
  const reg = parseRegistration(session());
  test("matches a live row by email, case-insensitively", () => {
    const row = { email: "tan@example.com", mobileNumber: "", status: "ACTIVE", customerName: "Tan" };
    expect(findCurrentSubscriber(reg, [row])).toEqual({ row, matchedOn: "email" });
  });
  test("matches a live row by mobile without the +65", () => {
    const row = { email: "other@x.com", mobileNumber: "91234567", status: "TRIAL_ACTIVE", customerName: "Tan" };
    expect(findCurrentSubscriber(reg, [row])).toEqual({ row, matchedOn: "mobile" });
  });
  test("matches a live row by full name in any word order and case", () => {
    const row = { email: "other@x.com", mobileNumber: "", status: "ACTIVE", customerName: "AH KOW TAN" };
    expect(findCurrentSubscriber(reg, [row])).toEqual({ row, matchedOn: "name" });
  });
  test("an email or mobile match beats a name match on an earlier row", () => {
    const byName = { email: "a@x.com", mobileNumber: "", status: "ACTIVE", customerName: "Tan Ah Kow" };
    const byEmail = { email: "tan@example.com", mobileNumber: "", status: "ACTIVE", customerName: "T" };
    expect(findCurrentSubscriber(reg, [byName, byEmail])).toEqual({ row: byEmail, matchedOn: "email" });
  });
  test("a one-word name never matches", () => {
    const one = parseRegistration(
      session({ custom_fields: [{ key: "fullname", type: "text", text: { value: "Tan" } }] as any, customer_details: { email: "z@z.com", phone: "", name: null } as any })
    );
    const row = { email: "other@x.com", mobileNumber: "", status: "ACTIVE", customerName: "Tan" };
    expect(findCurrentSubscriber(one, [row])).toBeNull();
  });
  test("former subscribers are welcome", () => {
    const row = { email: "tan@example.com", mobileNumber: "", status: "CANCELLED", customerName: "Tan Ah Kow" };
    expect(findCurrentSubscriber(reg, [row])).toBeNull();
  });
});

describe("eventLinkTarget", () => {
  test("payment page while seats are left", () => {
    const link = { active: true, restrictions: { completed_sessions: { count: 12, limit: 71 } } };
    expect(eventLinkTarget(link, CFG)).toBe(CFG.paymentUrl);
  });
  test("waitlist once the limit is reached or the link is off", () => {
    expect(eventLinkTarget({ active: true, restrictions: { completed_sessions: { count: 71, limit: 71 } } }, CFG)).toBe(CFG.waitlistUrl);
    expect(eventLinkTarget({ active: false, restrictions: null }, CFG)).toBe(CFG.waitlistUrl);
  });
  test("the slug finds the event", () => {
    expect(eventBySlug("outlook")?.linkId).toBe(LINK);
    expect(eventBySlug("nope")).toBeNull();
  });
});

describe("handleEventDeposit", () => {
  test("records, emails and pings a new registration", async () => {
    const f = fakeDeps({ sessionIds: ["cs_1", "cs_2"] });
    expect(await handleEventDeposit(session(), CFG, f.deps)).toBe("recorded");
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0].slice(1, 7)).toEqual(["Tan Ah Kow", "+6591234567", "Tan@Example.com", "@tanahkow", "", false]);
    expect(f.rows[0][9]).toBe("cs_live_abc");
    expect(f.emails).toEqual(["Tan@Example.com"]);
    expect(f.pings[0]).toContain("(3/70)");
  });

  test("skips a session already on the sheet", async () => {
    const f = fakeDeps({ sessionIds: ["cs_live_abc"] });
    expect(await handleEventDeposit(session(), CFG, f.deps)).toBe("duplicate");
    expect(f.rows).toHaveLength(0);
    expect(f.emails).toHaveLength(0);
    expect(f.pings).toHaveLength(0);
  });

  test("waits for an unpaid async session", async () => {
    const f = fakeDeps();
    expect(await handleEventDeposit(session({ payment_status: "unpaid" }), CFG, f.deps)).toBe("unpaid");
    expect(f.rows).toHaveLength(0);
  });

  test("flags a current subscriber and sends no confirmation", async () => {
    const f = fakeDeps({
      subscribers: [{ email: "tan@example.com", mobileNumber: "", status: "ACTIVE", customerName: "Tan Ah Kow" }],
    });
    expect(await handleEventDeposit(session(), CFG, f.deps)).toBe("subscriber");
    expect(f.rows[0][5]).toBe("YES, same email (ACTIVE)");
    expect(f.emails).toHaveLength(0);
    expect(f.pings[0]).toContain("current Navigator subscriber");
  });

  test("a failed email is reported in the ping, not thrown", async () => {
    const f = fakeDeps({ emailFails: true });
    expect(await handleEventDeposit(session(), CFG, f.deps)).toBe("recorded");
    expect(f.rows).toHaveLength(1);
    expect(f.pings[0]).toContain("Confirmation email failed");
  });

  test("escapes free text in the ping", async () => {
    const f = fakeDeps();
    const s = session({
      custom_fields: [{ key: "fullname", type: "text", text: { value: "<b>Tan</b> & co" } }] as any,
    });
    await handleEventDeposit(s, CFG, f.deps);
    expect(f.pings[0]).toContain("&lt;b&gt;Tan&lt;/b&gt; &amp; co");
  });
});
