import { createFileRoute, Link } from "@tanstack/react-router";
import { AlertForm } from "@/components/atlas/AlertForm";
import { DAILY_ALERTS_ON } from "@/lib/daily-alerts";
import { pageHead } from "@/lib/seo";

export const Route = createFileRoute("/alerts")({
  head: () => pageHead({ title: "Tender email alerts and RSS", description: DAILY_ALERTS_ON ? "Create a confirmed daily email digest or subscribe to live public tender searches by RSS." : "Follow any public tender search by RSS. You can also confirm an email alert now; the daily emails have not started yet.", path: "/alerts" }),
  component: () => <div className="mx-auto max-w-3xl px-4 py-12"><p className="eyebrow">Monitoring</p><h1 className="mt-1 text-4xl font-semibold">New tenders by email or RSS</h1><p className="mt-4 text-lg text-muted-foreground">Name your keywords and a country here, or build a search with CPV code, value and deadline and create the alert below its results. Every notice links to the official record.</p><AlertForm query={{ days: 7 }} choose /><div className="mt-8 rounded-md bg-secondary p-5"><h2 className="text-xl font-semibold">Prefer your own reader?</h2><p className="mt-2 text-sm text-muted-foreground">Every tender search has an RSS feed. Add your filters on the search page, then copy its RSS link into your reader or automation tool.</p><Link to="/tenders" className="mt-2 inline-flex min-h-11 items-center text-[oklch(0.5_0.16_40)] underline">Build a tender search</Link></div><p className="mt-6 text-xs text-muted-foreground">{DAILY_ALERTS_ON ? "To stop an alert, use the unsubscribe link in any digest." : "Every daily email will have a link to stop the alert."} Verification and unsubscribe links are single-purpose secrets; do not forward them.</p></div>,
});
