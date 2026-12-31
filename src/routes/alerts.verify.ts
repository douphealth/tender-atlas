import { createFileRoute } from "@tanstack/react-router";
import { cfBinding } from "@/lib/cf-env";
import { ALERTS_NOT_YET, DAILY_ALERTS_ON } from "@/lib/daily-alerts";
import type { AtlasEnv } from "@/lib/procurement/store";
import { actionPage, buttonForm, tokenHash } from "@/lib/notifications";

export const Route = createFileRoute("/alerts/verify")({
  // Opening the link only asks: programs that check the links of an email open them too, and must not confirm an alert
  // that somebody else asked for with this address. The button sends a POST.
  server: { handlers: { GET: async ({ request }) => {
    const { db, row, valid } = await find(request);
    if (!db || !valid) return invalid();
    if (!row) return unknown();
    if (row.verified) return confirmed();
    return actionPage("Confirm this alert?", `${DAILY_ALERTS_ON ? "You will get one email a day when there are new matches." : ALERTS_NOT_YET} If you did not ask for this alert, close this page: without your confirmation no alert is sent.`, buttonForm("Confirm this alert"));
  }, POST: async ({ request }) => {
    const { db, row, valid } = await find(request);
    if (!db || !valid) return invalid();
    if (!row) return unknown();
    if (!row.verified) await db.prepare("UPDATE alert_subscriptions SET verified = 1 WHERE id = ?").bind(row.id).run();
    return confirmed();
  } } },
});

const invalid = () => actionPage("Link unavailable", "This confirmation link is invalid or alerts are not configured.");
const unknown = () => actionPage("Link not recognised", "This confirmation link is invalid or has already been replaced.");
const confirmed = () => actionPage("Alert confirmed", DAILY_ALERTS_ON ? "Your daily tender alert is active. New matches come in one email a day, sent after 06:00 UTC. If today's emails have already gone out, yours start tomorrow." : `Your address is confirmed. ${ALERTS_NOT_YET}`);
async function find(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const db = cfBinding("DB") as unknown as AtlasEnv["DB"];
  const valid = token.length >= 40 && token.length <= 100;
  const row = db && valid ? await db.prepare("SELECT id, verified FROM alert_subscriptions WHERE verify_token_hash = ?").bind(await tokenHash(token)).first<{ id: string; verified: number }>() : null;
  return { db, row, valid };
}
