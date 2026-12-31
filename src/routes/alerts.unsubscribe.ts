import { createFileRoute } from "@tanstack/react-router";
import { cfBinding } from "@/lib/cf-env";
import type { AtlasEnv } from "@/lib/procurement/store";
import { actionPage, buttonForm } from "@/lib/notifications";

export const Route = createFileRoute("/alerts/unsubscribe")({
  // Opening the link only asks: programs that check the links of an email open them too, and must not end the alert.
  // The button here and the one of the mail program (List-Unsubscribe-Post) both send a POST.
  server: { handlers: { GET: async ({ request }) => {
    const { db, row, valid } = await find(request);
    if (!db || !valid) return invalid();
    if (!row) return removed();
    return actionPage("Stop this alert?", "You will get no more emails for this search, and your address is deleted from it.", buttonForm("Stop this alert"));
  }, POST: async ({ request }) => {
    const { db, row, valid } = await find(request);
    if (!db || !valid) return invalid();
    if (row) await db.batch([db.prepare("DELETE FROM alert_deliveries WHERE subscription_id = ?").bind(row.id), db.prepare("DELETE FROM alert_subscriptions WHERE id = ?").bind(row.id)]);
    return removed();
  } } },
});

const invalid = () => actionPage("Link unavailable", "This unsubscribe link is invalid.");
const removed = () => actionPage("Alert removed", "This email alert has been removed. No further digest will be sent for it.");
async function find(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const db = cfBinding("DB") as unknown as AtlasEnv["DB"];
  const valid = token.length >= 40 && token.length <= 100;
  const row = db && valid ? await db.prepare("SELECT id FROM alert_subscriptions WHERE unsubscribe_token = ?").bind(token).first<{ id: string }>() : null;
  return { db, row, valid };
}
