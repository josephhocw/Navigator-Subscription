// =============================================================================
// EVENT SHORT LINK — rho-navigator.com/<slug> (e.g. /outlook)
// =============================================================================
// The event blast shares one short link. While seats are left it opens the
// Stripe deposit page; once the payment link's seat limit is reached (or the
// link is switched off) it opens the waitlist form instead, so nobody lands on
// Stripe's dead "link inactive" page. Config: EVENTS in lib/event-deposit.ts.
// If Stripe can't be reached, it falls back to the payment page, which shows
// its own "seats full" message when that is the case.
// =============================================================================

import type { VercelRequest, VercelResponse } from "@vercel/node";
import Stripe from "stripe";
import { eventBySlug, eventLinkTarget } from "../lib/event-deposit.js";

const stripe = () => new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: "2025-08-27.basil" });

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  const slug = String(req.query.slug ?? "");
  const event = eventBySlug(slug);
  if (!event) {
    res.redirect(302, "/");
    return;
  }

  let target = event.cfg.paymentUrl;
  try {
    const link = await stripe().paymentLinks.retrieve(event.linkId);
    target = eventLinkTarget(link, event.cfg);
  } catch (err) {
    console.error(`event-link ${slug}: Stripe lookup failed, sending to the payment page`, err);
  }

  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, target);
}
