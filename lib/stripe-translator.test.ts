// Focused translator tests for the trial flows. These lock in behaviour that a
// live test-clock run verified on 2026-07-27 (the trialing→active event carries
// `items` in previous_attributes with an UNCHANGED price, which used to trigger
// a spurious PLAN_CHANGED alongside TRIAL_CONVERTED).

import { describe, test, expect } from "vitest";
import type Stripe from "stripe";
import { translate } from "./stripe-translator.js";
import type { SubscriberAction } from "./stripe-translator.js";

// Mapped prices from plans.ts.
const ALL_MARKETS = "price_1SNau9PApeZiCPK22ZjuVaKQ"; // test-mode All Markets
const US = "price_1SNb26PApeZiCPK25nSa9j6H"; // test-mode US

function updatedEvent(object: unknown, previous_attributes: unknown): Stripe.Event {
  return {
    type: "customer.subscription.updated",
    data: { object, previous_attributes },
  } as unknown as Stripe.Event;
}

function deletedEvent(object: unknown): Stripe.Event {
  return {
    type: "customer.subscription.deleted",
    data: { object },
  } as unknown as Stripe.Event;
}

const noopStripe = {} as unknown as Stripe;

/** A Stripe stub whose single invoice has the given status. */
const stripeWithInvoice = (status: string) =>
  ({
    invoices: { retrieve: async () => ({ id: "in_1", status }) },
  }) as unknown as Stripe;

describe("trial conversion (trialing → active)", () => {
  test("emits TRIAL_CONVERTED and NOT a spurious PLAN_CHANGED when the price is unchanged", async () => {
    const priceObj = { id: ALL_MARKETS, unit_amount: 38800 };
    const sub = {
      id: "sub_1",
      status: "active",
      latest_invoice: "in_1",
      items: { data: [{ price: priceObj, current_period_end: 1800000000 }] },
    };
    // previous_attributes carries status:trialing AND items (same price) — the
    // exact shape Stripe sends at conversion.
    const event = updatedEvent(sub, {
      status: "trialing",
      items: { data: [{ price: priceObj }] },
    });

    const actions = await translate(event, stripeWithInvoice("paid"));
    const kinds = actions.map((a) => a.kind);
    expect(kinds).toContain("TRIAL_CONVERTED");
    expect(kinds).not.toContain("PLAN_CHANGED");
    const tc = actions.find((a) => a.kind === "TRIAL_CONVERTED") as { planType: string };
    expect(tc.planType).toBe("ALL_MARKETS");
  });

  test("a genuine plan change (different price) still emits PLAN_CHANGED", async () => {
    const sub = {
      id: "sub_2",
      status: "active",
      items: { data: [{ price: { id: US, unit_amount: 14700 }, current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, {
      items: { data: [{ price: { id: ALL_MARKETS } }] }, // was All Markets, now US
    });
    const stripe = {
      subscriptions: {
        retrieve: async () => ({ discounts: [], items: { data: [{ price: { id: US, unit_amount: 14700 } }] } }),
      },
    } as unknown as Stripe;

    const actions = await translate(event, stripe);
    const kinds = actions.map((a) => a.kind);
    expect(kinds).toContain("PLAN_CHANGED");
    expect(kinds).not.toContain("TRIAL_CONVERTED");
  });

  // Regression, live incident 2026-08-03. A subscription-schedule rewrite ended
  // two trials without charging anything. The subscriptions went trialing →
  // active carrying a DRAFT invoice, and both subscribers were emailed "you're
  // now a full subscriber" — channel and signal groups revealed — three weeks
  // early, having paid nothing. The status flip is not proof of payment.
  for (const status of ["draft", "open", "void", "uncollectible"]) {
    test(`does NOT emit TRIAL_CONVERTED when the invoice is ${status}`, async () => {
      const priceObj = { id: ALL_MARKETS, unit_amount: 38800 };
      const sub = {
        id: "sub_unpaid",
        status: "active",
        latest_invoice: "in_1",
        items: { data: [{ price: priceObj, current_period_end: 1800000000 }] },
      };
      const event = updatedEvent(sub, {
        status: "trialing",
        items: { data: [{ price: priceObj }] },
      });

      const actions = await translate(event, stripeWithInvoice(status));
      expect(actions.map((a) => a.kind)).not.toContain("TRIAL_CONVERTED");
    });
  }

  test("does NOT emit TRIAL_CONVERTED when there is no invoice at all", async () => {
    const priceObj = { id: ALL_MARKETS, unit_amount: 38800 };
    const sub = {
      id: "sub_noinv",
      status: "active",
      latest_invoice: null,
      items: { data: [{ price: priceObj, current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, {
      status: "trialing",
      items: { data: [{ price: priceObj }] },
    });

    const actions = await translate(event, noopStripe);
    expect(actions.map((a) => a.kind)).not.toContain("TRIAL_CONVERTED");
  });

  test("an unpaid flip still does not raise a spurious PLAN_CHANGED", async () => {
    // The items-with-same-price false positive must stay suppressed even when
    // the conversion email is withheld, or the subscriber gets a plan-change
    // email instead of the welcome we just blocked.
    const priceObj = { id: ALL_MARKETS, unit_amount: 38800 };
    const sub = {
      id: "sub_unpaid_2",
      status: "active",
      latest_invoice: "in_1",
      items: { data: [{ price: priceObj, current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, {
      status: "trialing",
      items: { data: [{ price: priceObj }] },
    });

    const actions = await translate(event, stripeWithInvoice("draft"));
    expect(actions.map((a) => a.kind)).not.toContain("PLAN_CHANGED");
  });
});

describe("checkout attribution (referralSource)", () => {
  // Partner payment links bake subscription_data.metadata.ref into every sub
  // they create, so attribution must survive a bare link shared without the
  // ?client_reference_id URL param (2026-07-28, DrWealth cohort).
  function checkoutEvent(session: unknown): Stripe.Event {
    return {
      type: "checkout.session.completed",
      data: { object: session },
    } as unknown as Stripe.Event;
  }

  const session = {
    id: "cs_ref",
    mode: "subscription",
    subscription: "sub_ref",
    customer_details: { email: "ref@example.com", name: "Ref Person" },
    custom_fields: [],
    client_reference_id: null,
  };

  function stripeReturning(metadata: Record<string, string>): {
    stripe: Stripe;
    updates: unknown[];
  } {
    const updates: unknown[] = [];
    const stripe = {
      subscriptions: {
        retrieve: async () => ({
          id: "sub_ref",
          status: "trialing",
          start_date: 1753600000,
          discounts: [],
          metadata,
          items: {
            data: [
              {
                price: { id: ALL_MARKETS, unit_amount: 41700 },
                current_period_end: 1755000000,
              },
            ],
          },
        }),
        update: async (_id: string, params: unknown) => {
          updates.push(params);
          return {};
        },
      },
    } as unknown as Stripe;
    return { stripe, updates };
  }

  test("bare partner link: metadata.ref fills in when client_reference_id is absent", async () => {
    const { stripe, updates } = stripeReturning({ ref: "drwealth" });
    const actions = await translate(checkoutEvent(session), stripe);
    expect(actions[0]).toMatchObject({
      kind: "STARTED",
      referralSource: "drwealth",
    });
    // metadata already matches — no redundant stamp call.
    expect(updates).toHaveLength(0);
  });

  test("no URL param and no baked metadata → referralSource null", async () => {
    const { stripe, updates } = stripeReturning({});
    const actions = await translate(checkoutEvent(session), stripe);
    expect(actions[0]).toMatchObject({ kind: "STARTED", referralSource: null });
    expect(updates).toHaveLength(0);
  });

  test("URL param wins over baked metadata and stamps it", async () => {
    const { stripe, updates } = stripeReturning({ ref: "drwealth" });
    const actions = await translate(
      checkoutEvent({ ...session, client_reference_id: "otherpartner" }),
      stripe
    );
    expect(actions[0]).toMatchObject({
      kind: "STARTED",
      referralSource: "otherpartner",
    });
    expect(updates).toHaveLength(1);
  });
});

describe("cancellation scheduled / undone (isTrial)", () => {
  // Mirrors STARTED's isTrial?: boolean (set from subscription.status ===
  // "trialing") so the lifecycle can tell a trial-time cancellation apart
  // from a paid one when it starts consuming this flag.
  test("scheduling a cancellation while trialing → CANCELLATION_SCHEDULED isTrial=true", async () => {
    const sub = {
      id: "sub_cs_trial",
      status: "trialing",
      cancel_at_period_end: true,
      cancel_at: null,
      cancellation_details: { comment: null, feedback: null, reason: null },
      items: { data: [{ current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, { cancel_at_period_end: false });

    const actions = await translate(event, noopStripe);
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "CANCELLATION_SCHEDULED", isTrial: true })
    );
  });

  test("scheduling a cancellation while active → CANCELLATION_SCHEDULED isTrial=false", async () => {
    const sub = {
      id: "sub_cs_active",
      status: "active",
      cancel_at_period_end: true,
      cancel_at: null,
      cancellation_details: { comment: null, feedback: null, reason: null },
      items: { data: [{ current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, { cancel_at_period_end: false });

    const actions = await translate(event, noopStripe);
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "CANCELLATION_SCHEDULED", isTrial: false })
    );
  });

  test("scheduling via cancel_at (current portal behavior) while trialing → CANCELLATION_SCHEDULED isTrial=true", async () => {
    // The other three cases above go through cancel_at_period_end (the older
    // mechanism). This guards the cancel_at route — "current portal behavior"
    // per the source comment — so a future refactor that splits the two
    // routes apart can't drop isTrial on the live path unnoticed.
    const sub = {
      id: "sub_cs_cancelat_trial",
      status: "trialing",
      cancel_at: 1800000000,
      cancel_at_period_end: false,
      cancellation_details: { comment: null, feedback: null, reason: null },
      items: { data: [{ current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, { cancel_at: null });

    const actions = await translate(event, noopStripe);
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "CANCELLATION_SCHEDULED", isTrial: true })
    );
  });

  test("undoing a cancellation while trialing → CANCELLATION_UNDONE isTrial=true", async () => {
    const sub = {
      id: "sub_cu_trial",
      status: "trialing",
      cancel_at_period_end: false,
      cancel_at: null,
      items: { data: [{ current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, { cancel_at_period_end: true });

    const actions = await translate(event, noopStripe);
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "CANCELLATION_UNDONE", isTrial: true })
    );
  });

  test("undoing a cancellation while active → CANCELLATION_UNDONE isTrial=false", async () => {
    const sub = {
      id: "sub_cu_active",
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      items: { data: [{ current_period_end: 1800000000 }] },
    };
    const event = updatedEvent(sub, { cancel_at_period_end: true });

    const actions = await translate(event, noopStripe);
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "CANCELLATION_UNDONE", isTrial: false })
    );
  });

  // Moving a scheduled cancellation to an earlier date by hand (YAP KIN FUNG,
  // 2026-12-01: period-end cancel on 9 Feb moved to cancel_at 10 Dec after a 2/3
  // refund). Stripe flips cancel_at_period_end true -> false in the same write,
  // which used to read as an undo: sheet back to ACTIVE and a "still active" email.
  test("moving a period-end cancellation to an explicit cancel_at → CANCELLATION_SCHEDULED on the new date, not UNDONE", async () => {
    const DEC_10 = 1796918340; // 10 Dec 2026 23:59 SGT
    const FEB_9 = 1802188740; // 9 Feb 2027 23:59 SGT
    const sub = {
      id: "sub_resched",
      status: "active",
      cancel_at: DEC_10,
      cancel_at_period_end: false,
      cancellation_details: { comment: null, feedback: null, reason: null },
      items: { data: [{ current_period_end: DEC_10 }] },
    };
    const event = updatedEvent(sub, { cancel_at: FEB_9, cancel_at_period_end: true });

    const actions = await translate(event, noopStripe);
    expect(actions.map((a) => a.kind)).not.toContain("CANCELLATION_UNDONE");
    expect(actions).toContainEqual(
      expect.objectContaining({
        kind: "CANCELLATION_SCHEDULED",
        accessEndDate: new Date(DEC_10 * 1000),
        isTrial: false,
      })
    );
  });

  test("moving cancel_at from one date to another → CANCELLATION_SCHEDULED on the new date", async () => {
    const sub = {
      id: "sub_resched_at",
      status: "active",
      cancel_at: 1_796_000_000,
      cancel_at_period_end: false,
      cancellation_details: { comment: null, feedback: null, reason: null },
      items: { data: [{ current_period_end: 1_801_000_000 }] },
    };
    const event = updatedEvent(sub, { cancel_at: 1_801_000_000 });

    const actions = await translate(event, noopStripe);
    expect(actions).toContainEqual(
      expect.objectContaining({ kind: "CANCELLATION_SCHEDULED", accessEndDate: new Date(1_796_000_000 * 1000) })
    );
  });

  test("cancel_at_period_end cleared while cancel_at stays set on the same date → neither SCHEDULED nor UNDONE", async () => {
    const sub = {
      id: "sub_same_date",
      status: "active",
      cancel_at: 1_801_000_000,
      cancel_at_period_end: false,
      items: { data: [{ current_period_end: 1_801_000_000 }] },
    };
    const event = updatedEvent(sub, { cancel_at_period_end: true });

    const kinds = (await translate(event, noopStripe)).map((a) => a.kind);
    expect(kinds).not.toContain("CANCELLATION_UNDONE");
    expect(kinds).not.toContain("CANCELLATION_SCHEDULED");
  });
});

describe("subscription deleted (win-back detection)", () => {
  test("a trial that never charged → ENDED wasUnconvertedTrial=true", async () => {
    const event = deletedEvent({ id: "sub_3", trial_end: 1790000000 });
    const stripe = {
      invoices: { list: async () => ({ data: [{ amount_paid: 0 }] }) },
    } as unknown as Stripe;

    const actions = await translate(event, stripe);
    expect(actions).toEqual([
      { kind: "ENDED", stripeSubscriptionId: "sub_3", wasUnconvertedTrial: true },
    ]);
  });

  test("a trial that DID charge → ENDED wasUnconvertedTrial=false", async () => {
    const event = deletedEvent({ id: "sub_4", trial_end: 1790000000 });
    const stripe = {
      invoices: { list: async () => ({ data: [{ amount_paid: 41700 }] }) },
    } as unknown as Stripe;

    const actions = await translate(event, stripe);
    expect(actions[0]).toMatchObject({ kind: "ENDED", wasUnconvertedTrial: false });
  });

  test("a normal (non-trial) cancellation → ENDED wasUnconvertedTrial=false, no invoice lookup", async () => {
    const event = deletedEvent({ id: "sub_5" }); // no trial_end
    let called = false;
    const stripe = {
      invoices: { list: async () => { called = true; return { data: [] }; } },
    } as unknown as Stripe;

    const actions = await translate(event, stripe);
    expect(actions[0]).toMatchObject({ kind: "ENDED", wasUnconvertedTrial: false });
    expect(called).toBe(false); // skips the API call entirely when there was no trial
  });
});

// Regression, 2026-08-09. A downgrade arranged by hand through the API is a
// TWO-step operation — Stripe refuses `phases` on a `from_subscription` create,
// so the schedule is born with phase 1 holding a COPY of the current plan and a
// second request rewrites it. The webhook fires on step 1 and read that copy,
// so YAP KIN FUNG was emailed "downgrading to All Markets" while actually
// moving to US Market, and the coupon sync ran against the wrong tier.
describe("downgrade scheduled (subscription schedule attached)", () => {
  const subWithSchedule = (currentPrice: string) => ({
    id: "sub_sched",
    status: "trialing",
    schedule: "sub_sched_1",
    items: { data: [{ price: { id: currentPrice }, current_period_end: 1800000000 }] },
  });

  /** A Stripe stub whose schedule's phase 1 targets `pendingPrice`. */
  const stripeWithSchedule = (currentPrice: string, pendingPrice: string) =>
    ({
      subscriptionSchedules: {
        retrieve: async () => ({
          id: "sub_sched_1",
          phases: [
            { items: [{ price: currentPrice }], end_date: 1800000000 },
            { items: [{ price: pendingPrice }] },
          ],
        }),
      },
    }) as unknown as Stripe;

  test("emits DOWNGRADE_SCHEDULED with the pending plan when the next phase differs", async () => {
    const event = updatedEvent(subWithSchedule(ALL_MARKETS), { schedule: null });

    const actions = await translate(event, stripeWithSchedule(ALL_MARKETS, US));
    expect(actions).toContainEqual(
      expect.objectContaining({
        kind: "DOWNGRADE_SCHEDULED",
        currentPlanType: "ALL_MARKETS",
        pendingPlanType: "US",
        periodEnd: 1800000000,
      })
    );
  });

  test("emits NOTHING when the next phase carries the SAME price as the subscription", async () => {
    const event = updatedEvent(subWithSchedule(ALL_MARKETS), { schedule: null });

    const actions = await translate(event, stripeWithSchedule(ALL_MARKETS, ALL_MARKETS));
    expect(actions.map((a) => a.kind)).not.toContain("DOWNGRADE_SCHEDULED");
  });
});

// =============================================================================
// Deferred trial welcome — live incident 2026-08-09/10. At a cohort trial end
// Stripe flips trialing → active at the deadline but may charge up to an hour
// later, so the paid-invoice guard suppressed every welcome. The flip must
// leave a marker action so the RENEWED that fires when the money lands knows
// to send the welcome then.
// =============================================================================
describe("deferred trial welcome (unpaid flip leaves a marker)", () => {
  const priceObj = { id: ALL_MARKETS, unit_amount: 38800 };
  const flipEvent = (subId: string) =>
    updatedEvent(
      {
        id: subId,
        status: "active",
        latest_invoice: "in_1",
        items: { data: [{ price: priceObj, current_period_end: 1800000000 }] },
      },
      { status: "trialing", items: { data: [{ price: priceObj }] } }
    );

  test("an unpaid flip emits TRIAL_CONVERSION_PENDING carrying the sub id", async () => {
    const actions = await translate(flipEvent("sub_pend"), stripeWithInvoice("open"));
    const pending = actions.find((a) => a.kind === "TRIAL_CONVERSION_PENDING") as
      | { stripeSubscriptionId: string }
      | undefined;
    expect(pending).toBeDefined();
    expect(pending!.stripeSubscriptionId).toBe("sub_pend");
    expect(actions.map((a) => a.kind)).not.toContain("TRIAL_CONVERTED");
  });

  test("a flip with no invoice at all also emits TRIAL_CONVERSION_PENDING", async () => {
    const event = updatedEvent(
      {
        id: "sub_noinv2",
        status: "active",
        latest_invoice: null,
        items: { data: [{ price: priceObj, current_period_end: 1800000000 }] },
      },
      { status: "trialing", items: { data: [{ price: priceObj }] } }
    );
    const actions = await translate(event, noopStripe);
    expect(actions.map((a) => a.kind)).toContain("TRIAL_CONVERSION_PENDING");
  });

  test("a PAID flip emits TRIAL_CONVERTED and NOT the pending marker", async () => {
    const actions = await translate(flipEvent("sub_paid"), stripeWithInvoice("paid"));
    const kinds = actions.map((a) => a.kind);
    expect(kinds).toContain("TRIAL_CONVERTED");
    expect(kinds).not.toContain("TRIAL_CONVERSION_PENDING");
  });
});

import { ANNUAL_LIST_PRICE_IDS } from "./plans.js";

const LIVE_NEW_ALL = "price_1Te9XoPApeZiCPK2HqYrNNK1";
const LIVE_ANNUAL_ALL = ANNUAL_LIST_PRICE_IDS.live.ALL_MARKETS;

describe("billing interval on actions", () => {
  test("PLAN_CHANGED quarter -> year (same plan) carries both intervals, the period end and the charge", async () => {
    const newPrice = { id: LIVE_ANNUAL_ALL, unit_amount: 139000, recurring: { interval: "year", interval_count: 1 } };
    const sub = {
      id: "sub_a",
      status: "active",
      items: { data: [{ id: "si_1", price: newPrice, current_period_end: 1_822_000_000 }] },
      discounts: [],
      latest_invoice: "in_up",
    };
    const event = updatedEvent(sub, { items: { data: [{ price: { id: LIVE_NEW_ALL } }] } });
    const stripe = {
      subscriptions: {
        retrieve: async () => ({
          ...sub,
          discounts: [{ coupon: { id: "NAV100", amount_off: 10000 } }],
          // A credit balance makes amount_paid lower than total; chargedToday
          // must follow what was actually paid (the preview's amount_due).
          latest_invoice: { id: "in_up", status: "paid", billing_reason: "subscription_update", total: 120000, amount_paid: 98765 },
        }),
      },
    } as unknown as Stripe;

    const actions = await translate(event, stripe);
    const pc = actions.find((a) => a.kind === "PLAN_CHANGED") as Extract<
      SubscriberAction,
      { kind: "PLAN_CHANGED" }
    >;
    expect(pc).toBeDefined();
    expect(pc.newPlanType).toBe("ALL_MARKETS");
    expect(pc.previousBillingInterval).toBe("quarter");
    expect(pc.billingInterval).toBe("year");
    expect(pc.newSubscriptionPrice).toBe(1290);
    expect(pc.periodEnd.getTime()).toBe(1_822_000_000 * 1000);
    expect(pc.chargedToday).toBe(987.65);
  });

  test("PLAN_CHANGED on a plain quarterly plan change has chargedToday null", async () => {
    const newPrice = { id: LIVE_NEW_ALL, unit_amount: 41700, recurring: { interval: "month", interval_count: 3 } };
    const sub = {
      id: "sub_b",
      status: "active",
      items: { data: [{ id: "si_1", price: newPrice, current_period_end: 1_822_000_000 }] },
      discounts: [],
      latest_invoice: "in_cycle",
    };
    const event = updatedEvent(sub, { items: { data: [{ price: { id: US } }] } });
    const stripe = {
      subscriptions: {
        retrieve: async () => ({
          ...sub,
          latest_invoice: { id: "in_cycle", status: "paid", billing_reason: "subscription_cycle", total: 41700 },
        }),
      },
    } as unknown as Stripe;
    const pc = (await translate(event, stripe)).find((a) => a.kind === "PLAN_CHANGED") as Extract<
      SubscriberAction,
      { kind: "PLAN_CHANGED" }
    >;
    expect(pc.previousBillingInterval).toBe("quarter");
    expect(pc.billingInterval).toBe("quarter");
    expect(pc.chargedToday).toBeNull();
  });

  // The coupon shortfall refund finds the plan-change invoice by time, and a
  // Stripe redelivery can arrive hours later — so the anchor is the event's
  // own timestamp, never "now".
  test("PLAN_CHANGED carries the event's created time", async () => {
    const newPrice = { id: LIVE_NEW_ALL, unit_amount: 41700 };
    const sub = {
      id: "sub_c",
      status: "active",
      items: { data: [{ id: "si_1", price: newPrice, current_period_end: 1_822_000_000 }] },
      discounts: [],
    };
    const event = {
      ...updatedEvent(sub, { items: { data: [{ price: { id: US } }] } }),
      created: 1795394148,
    } as Stripe.Event;
    const stripe = { subscriptions: { retrieve: async () => ({ ...sub, latest_invoice: null }) } } as unknown as Stripe;
    const pc = (await translate(event, stripe)).find((a) => a.kind === "PLAN_CHANGED") as Extract<
      SubscriberAction,
      { kind: "PLAN_CHANGED" }
    >;
    expect(pc.eventCreated?.getTime()).toBe(1795394148 * 1000);
  });

  // The annual switch clears a portal-scheduled cancellation in the same write.
  // The lifecycle's ANNUAL_SWITCH path owns that status flip and the email, so
  // the same event must not also emit CANCELLATION_UNDONE.
  const annualSwitchClearingCancel = (prevPriceId: string, newPrice: { id: string; unit_amount: number; recurring: object }) => {
    const sub = {
      id: "sub_ac",
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      items: { data: [{ id: "si_1", price: newPrice, current_period_end: 1_822_000_000 }] },
      discounts: [],
      latest_invoice: "in_up",
    };
    const event = updatedEvent(sub, { items: { data: [{ price: { id: prevPriceId } }] }, cancel_at: 1_795_000_000 });
    const stripe = {
      subscriptions: {
        retrieve: async () => ({
          ...sub,
          latest_invoice: { id: "in_up", status: "paid", billing_reason: "subscription_update", total: 139000, amount_paid: 139000 },
        }),
      },
    } as unknown as Stripe;
    return translate(event, stripe);
  };

  test("a quarter -> year switch on the same plan that clears cancel_at emits PLAN_CHANGED only, no CANCELLATION_UNDONE", async () => {
    const kinds = (await annualSwitchClearingCancel(LIVE_NEW_ALL, { id: LIVE_ANNUAL_ALL, unit_amount: 139000, recurring: { interval: "year", interval_count: 1 } })).map((a) => a.kind);
    expect(kinds).toContain("PLAN_CHANGED");
    expect(kinds).not.toContain("CANCELLATION_UNDONE");
  });

  test("a quarterly plan change that clears cancel_at still emits CANCELLATION_UNDONE", async () => {
    const kinds = (await annualSwitchClearingCancel(US, { id: LIVE_NEW_ALL, unit_amount: 41700, recurring: { interval: "month", interval_count: 3 } })).map((a) => a.kind);
    expect(kinds).toContain("PLAN_CHANGED");
    expect(kinds).toContain("CANCELLATION_UNDONE");
  });
});

// =============================================================================
// The quarterly Pepperstone PAIR (NAV21 + NAV30 both attached, each restricted
// to its own products). Col I and col J must reflect the one that applies to
// the plan, not whichever happens to be first.
// =============================================================================
import { effectivePrice, couponCodeFromDiscounts } from "./stripe-translator.js";

describe("Pepperstone pair — price and coupon code", () => {
  const d = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id: `di_${id}`, coupon: { id, ...extra } }) as unknown as Stripe.Discount;
  const NAV21 = d("gcUCHGHv", { amount_off: 2100, name: "Pepperstone-21qtr-Singles" });
  const NAV30 = d("7imb0DBR", { amount_off: 3000, name: "Pepperstone-30qtr-ComboAllMarkets" });
  const EARLY10 = d("EARLY10", { percent_off: 10, name: "Early sign-up 10% (first quarter)" });

  test("All Markets with the pair: $387, code NAV30", () => {
    expect(effectivePrice(41700, [NAV21, NAV30], "ALL_MARKETS")).toBe(387);
    expect(couponCodeFromDiscounts([NAV21, NAV30], "ALL_MARKETS")).toBe("NAV30");
  });

  test("HK with the pair: $147, code NAV21 (order doesn't matter)", () => {
    expect(effectivePrice(16800, [NAV30, NAV21], "HK")).toBe(147);
    expect(couponCodeFromDiscounts([NAV30, NAV21], "HK")).toBe("NAV21");
  });

  test("pair + EARLY10: fixed amounts first, then the percentage — $348.30", () => {
    expect(effectivePrice(41700, [NAV21, NAV30, EARLY10], "ALL_MARKETS")).toBe(348.3);
    expect(couponCodeFromDiscounts([NAV21, NAV30, EARLY10], "ALL_MARKETS")).toBe(
      "NAV30 + Early sign-up 10% (first quarter)"
    );
  });

  test("a single coupon still behaves as before", () => {
    expect(effectivePrice(41700, [NAV30], "ALL_MARKETS")).toBe(387);
    expect(couponCodeFromDiscounts([NAV30], "ALL_MARKETS")).toBe("NAV30");
    expect(effectivePrice(41700, [EARLY10], "ALL_MARKETS")).toBe(375.3);
  });

  test("a wrong-tier coupon alone (pre-pair) still shows its code but doesn't discount", () => {
    expect(effectivePrice(41700, [NAV21], "ALL_MARKETS")).toBe(417);
    expect(couponCodeFromDiscounts([NAV21], "ALL_MARKETS")).toBe("NAV21");
  });

  test("PLAN_CHANGED with the pair records NAV30 at $387", async () => {
    const newPrice = { id: LIVE_NEW_ALL, unit_amount: 41700 };
    const sub = {
      id: "sub_pair",
      status: "active",
      items: { data: [{ id: "si_1", price: newPrice, current_period_end: 1_822_000_000 }] },
      discounts: [],
    };
    const event = updatedEvent(sub, { items: { data: [{ price: { id: US } }] } });
    const stripe = {
      subscriptions: { retrieve: async () => ({ ...sub, discounts: [NAV21, NAV30], latest_invoice: null }) },
    } as unknown as Stripe;
    const pc = (await translate(event, stripe)).find((a) => a.kind === "PLAN_CHANGED") as Extract<
      SubscriberAction,
      { kind: "PLAN_CHANGED" }
    >;
    expect(pc.newSubscriptionPrice).toBe(387);
    expect(pc.newCouponCode).toBe("NAV30");
    expect(pc.newCouponDiscount).toBe(true);
  });
});
