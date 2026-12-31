import { createFileRoute } from "@tanstack/react-router";
import { cfBinding } from "@/lib/cf-env";
import { z } from "zod";
import type { AtlasEnv } from "@/lib/procurement/store";
import { alertQuerySchema, emailSchema, escapeHtml, emailLayout, sendEmail, tokenHash, verifyTurnstile } from "@/lib/notifications";
import { ALERTS_NOT_YET, DAILY_ALERTS_ON } from "@/lib/daily-alerts";
import { describeSearch } from "@/lib/procurement/describe";
import { abs } from "@/lib/site";

const input = z.object({ email: emailSchema, query: alertQuerySchema, turnstileToken: z.string().max(2048), website: z.string().max(0).optional().or(z.literal("")) }).strict();
const HOW = "The alert starts when you press the button on that page. If you did not ask for it, ignore this email and no alert is sent.";
const env = (): AtlasEnv => ({
  DB: cfBinding("DB") as unknown as AtlasEnv["DB"], TURNSTILE_SECRET_KEY: process.env["TURNSTILE_SECRET_KEY"],
  RESEND_API_KEY: process.env["RESEND_API_KEY"], NOTIFICATION_FROM_EMAIL: process.env["NOTIFICATION_FROM_EMAIL"],
});

export const Route = createFileRoute("/api/public/alerts")({
  server: { handlers: { POST: async ({ request }) => {
    let data: z.infer<typeof input>;
    try { data = input.parse(await request.json()); } catch { return Response.json({ error: "Enter a valid email and search." }, { status: 400 }); }
    const environment = env();
    if (!environment.DB || !environment.TURNSTILE_SECRET_KEY || !environment.RESEND_API_KEY || !environment.NOTIFICATION_FROM_EMAIL) return Response.json({ error: "Email alerts are not configured yet. You can use the RSS feed now." }, { status: 503 });
    if (!await verifyTurnstile(data.turnstileToken, request, environment.TURNSTILE_SECRET_KEY)) return Response.json({ error: "Anti-spam verification failed. Please try again." }, { status: 403 });
    const verifyToken = crypto.randomUUID() + crypto.randomUUID();
    const unsubscribeToken = crypto.randomUUID() + crypto.randomUUID();
    const id = crypto.randomUUID();
    const query = JSON.stringify(data.query);
    // Asked for again, an alert keeps its unsubscribe link: the one in earlier emails must still stop it. It also stays
    // confirmed, so that nobody can pause somebody else's alert by asking for it once more.
    await environment.DB.prepare(`INSERT INTO alert_subscriptions (id, email, query, verify_token_hash, unsubscribe_token_hash, unsubscribe_token, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email, query) DO UPDATE SET verify_token_hash=excluded.verify_token_hash`)
      .bind(id, data.email.toLowerCase(), query, await tokenHash(verifyToken), await tokenHash(unsubscribeToken), unsubscribeToken, new Date().toISOString()).run();
    const verifyUrl = abs(`/alerts/verify?token=${encodeURIComponent(verifyToken)}`);
    const sent = await sendEmail(environment, { to: data.email, subject: "Confirm your TenderAtlas alert",
      html: emailLayout("Confirm your tender alert", `<p>${DAILY_ALERTS_ON ? "Confirm this daily search alert:" : `${ALERTS_NOT_YET} Confirm this alert:`}</p><p style="font-size:17px"><strong>${escapeHtml(describeSearch(data.query))}</strong></p><p><a href="${verifyUrl}" style="color:#a54124">Open the page to confirm</a></p><p style="font-size:14px">${HOW}</p>`),
      text: `Confirm your TenderAtlas alert (${describeSearch(data.query)}): ${verifyUrl}\n\n${HOW}${DAILY_ALERTS_ON ? "" : `\n\n${ALERTS_NOT_YET}`}` });
    if (!sent) return Response.json({ error: "The confirmation email could not be sent. Please try again." }, { status: 502 });
    return Response.json({ ok: true }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } } },
});
