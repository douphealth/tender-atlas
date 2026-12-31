import { z } from "zod";
import { SITE_URL } from "./site";
import type { AtlasEnv, D1Database } from "./procurement/store";
import { collect, parseSearch, type Notice } from "./procurement/sources";
import { storedSearch } from "./procurement/store";
import { describeSearch, searchPath } from "./procurement/describe";
import { reconcileNotices } from "./procurement/reconcile";
import { abs } from "./site";

export const emailSchema = z.string().trim().email().max(254);
export const alertQuerySchema = z.object({
  q: z.string().max(100).optional(), source: z.string().max(20).optional(), country: z.string().max(3).optional(),
  cpv: z.string().max(12).optional(), days: z.number().int().min(7).max(90).optional(),
  deadline: z.enum(["any", "open", "48h", "7d"]).optional(), minValueEur: z.number().min(0).max(1e12).optional(), maxValueEur: z.number().min(0).max(1e12).optional(),
}).strict();

export async function verifyTurnstile(token: string, request: Request, secret?: string): Promise<boolean> {
  if (!secret || !token) return false;
  const body = new URLSearchParams({ secret, response: token.slice(0, 2048) });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) body.set("remoteip", ip);
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const result = await response.json() as { success?: boolean };
    return response.ok && result.success === true;
  } catch { return false; }
}

interface EmailMessage { to: string; subject: string; html: string; text: string; headers?: Record<string, string> }
export const sendEmail = async (env: AtlasEnv, message: EmailMessage): Promise<boolean> => (await postEmail(env, message)) === "accepted";

/**
 * "unknown": the connection broke before the answer, so the email may have gone out. It is then asked for once more under
 * the same key, which Resend takes as the same email, not as a second one.
 */
async function postEmail(env: AtlasEnv, message: EmailMessage): Promise<"accepted" | "refused" | "unknown"> {
  if (!env.RESEND_API_KEY || !env.NOTIFICATION_FROM_EMAIL) return "refused";
  const key = crypto.randomUUID();
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ from: env.NOTIFICATION_FROM_EMAIL, to: [message.to], subject: message.subject, html: message.html, text: message.text, ...(message.headers ? { headers: message.headers } : {}) }),
      });
      return response.ok ? "accepted" : "refused";
    } catch { /* asked for again, or unknown */ }
  }
  return "unknown";
}

export async function tokenHash(token: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function emailLayout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#f5f3ed;color:#17263e;font-family:Arial,sans-serif"><main style="max-width:640px;margin:auto;padding:32px"><p style="font-size:12px;letter-spacing:2px;color:#a54124">TENDERATLAS</p><h1 style="font-family:Georgia,serif;font-size:30px">${escapeHtml(title)}</h1>${body}<p style="font-size:12px;color:#667085;margin-top:32px">Official notice data remains authoritative. Always verify the source before bidding.</p></main></body></html>`;
}

/** `form` is trusted HTML, for a page that asks before it acts. */
export function actionPage(title: string, message: string, form = ""): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${escapeHtml(title)} | TenderAtlas</title></head><body style="margin:0;background:#f5f3ed;color:#17263e;font-family:Arial,sans-serif"><main style="max-width:640px;margin:12vh auto;padding:32px"><p style="letter-spacing:2px;color:#a54124">TENDERATLAS</p><h1 style="font-family:Georgia,serif">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${form}<p><a href="/" style="color:#a54124">Return to TenderAtlas</a></p></main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

/** The button of such a page. It sends a POST to the address of the page itself, so the token of the link goes with it. */
export const buttonForm = (label: string) => `<form method="post"><button type="submit" style="min-height:44px;padding:0 20px;border:0;background:#17263e;color:#fff;font-size:16px;cursor:pointer">${escapeHtml(label)}</button></form>`;

/** Notices named in one email. The email says how many more there are and links to them. */
const DIGEST_ITEMS = 20;
/**
 * Alerts handled in one request. Cloudflare's free plan stops a request at 50 calls to anything outside, the database
 * included. One alert needs up to 15, because it also asks TED and KIMDIS themselves: the archive keeps only the newest
 * notices of each ingest and misses most TED matches. The first may need 5 more to make the kept lists, and the request
 * itself 3. With two alerts that is 38 when everything goes wrong at once; a third would come too close to 50.
 */
export const ALERTS_PER_PART = 2;
/** Emails in one day. The free Resend plan stops at 100, and confirmations and dossier orders need some of those. */
export const EMAILS_PER_DAY = 80;
/** Looks back further than a day, so that a missed run or a weekend loses nothing. Sent notices are never sent again. */
const DIGEST_DAYS = 3;

/**
 * How far a day's emails have come: the last alert handled, and the emails sent and failed so far. `held`: the day ended
 * there at the limit, and the next day goes on after that alert (./scheduled.ts).
 */
export interface AlertProgress { day: string; created: string; id: string; sent: number; failed: number; held?: boolean }
/**
 * `sent` and `failed` count the whole day so far. `more`: alerts are left for the next part. `held`: the day's limit was
 * reached before every alert was handled.
 */
export interface AlertReport { sent: number; failed: number; more: boolean; held?: boolean }

/**
 * Sends the next few alerts of the day. `note` keeps the progress and runs before each alert, so an alert that stops
 * the request is passed over that day and cannot stop the others too. DIGEST_DAYS brings the day after what it had not noted.
 * It is noted as failed until it is done, so that such an alert shows in the day's count.
 */
export async function sendAlertPart(env: AtlasEnv, progress: AlertProgress, note: (progress: AlertProgress) => Promise<void>, ask: typeof collect = collect): Promise<AlertReport> {
  if (!env.DB || !env.RESEND_API_KEY || !env.NOTIFICATION_FROM_EMAIL) throw new Error("Email is not configured");
  const due = (await env.DB.prepare("SELECT id, email, query, unsubscribe_token, created_at FROM alert_subscriptions WHERE verified = 1 AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT ?")
    .bind(progress.created, progress.id, ALERTS_PER_PART + 1).all<AlertRow>()).results;
  let { created, id, sent, failed } = progress;
  const { day } = progress;
  for (const alert of due.slice(0, ALERTS_PER_PART)) {
    if (sent >= EMAILS_PER_DAY) {
      await note({ day, created, id, sent, failed, held: true });
      return { sent, failed, more: false, held: true };
    }
    ({ created_at: created, id } = alert);
    await note({ day, created, id, sent, failed: failed + 1 });
    const result = await sendAlert(env, env.DB, alert, ask).catch((error) => { console.error("Alert failed", error); return "failed" as const; });
    if (result === "sent") sent++;
    if (result === "failed") failed++;
  }
  const more = due.length > ALERTS_PER_PART;
  if (more) await note({ day, created, id, sent, failed });
  return { sent, failed, more };
}

interface AlertRow { id: string; email: string; query: string; unsubscribe_token: string; created_at: string }
async function sendAlert(env: AtlasEnv, db: D1Database, subscription: AlertRow, ask: typeof collect): Promise<"sent" | "nothing new" | "failed"> {
  const query = JSON.parse(subscription.query) as Record<string, unknown>;
  const params = { ...parseSearch(query), days: 7, page: 1 };
  const stored = await storedSearch(params, db);
  const direct = await ask(params, env, ["ted", "gr"]).catch(() => null);
  // Without the archive an empty answer only counts when at least one publisher really answered.
  if (!stored && !Object.values(direct?.health ?? {}).some((h) => h.status === "ok")) return "failed";
  const found = new Map([...(stored?.items ?? []), ...(direct?.items ?? [])].map((n) => [n.id, n]));
  const items: Notice[] = reconcileNotices([...found.values()]);
  const delivered = await db.prepare("SELECT notice_id FROM alert_deliveries WHERE subscription_id = ?").bind(subscription.id).all<{ notice_id: string }>();
  const previous = new Set(delivered.results.map((r) => r.notice_id));
  const cutoff = new Date(Date.now() - DIGEST_DAYS * 86400000).toISOString().slice(0, 10);
  // What can still be bid for comes first, then the newest.
  const fresh = items.filter((n) => n.publishedAt && n.publishedAt >= cutoff && !previous.has(n.id))
    .sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || b.publishedAt!.localeCompare(a.publishedAt!));
  const chosen = fresh.slice(0, DIGEST_ITEMS);
  if (!chosen.length) return "nothing new";
  // Noted before the email goes out: a run that breaks off in between must not send the same notices again. Only what is
  // noted here is sent: nothing when the alert was stopped a moment ago, or when another request has just noted it.
  const now = new Date().toISOString();
  const noted = new Set((await db.prepare(`INSERT OR IGNORE INTO alert_deliveries (subscription_id, notice_id, sent_at)
    SELECT s.id, n.value, ? FROM alert_subscriptions s, json_each(?) n WHERE s.id = ? AND s.verified = 1 RETURNING notice_id`)
    .bind(now, JSON.stringify(chosen.map((n) => n.id)), subscription.id).all<{ notice_id: string }>()).results.map((r) => r.notice_id));
  const notices = chosen.filter((n) => noted.has(n.id));
  if (!notices.length) return "nothing new";
  const more = fresh.length - chosen.length;
  const words = describeSearch(params);
  const searchUrl = abs(searchPath(query));
  const state = (n: Notice) => (n.status === "awarded" ? "Awarded" : n.status === "cancelled" ? "Cancelled" : n.deadlineAt ? `Deadline ${n.deadlineAt}` : "Deadline not disclosed");
  const list = notices.map((n) => `<li style="margin:16px 0"><a href="${abs(`/tenders/${n.source}/${encodeURIComponent(n.noticeId)}`)}" style="color:#17263e"><strong>${escapeHtml(n.title)}</strong></a><br><span style="color:#667085;font-size:13px">${escapeHtml(n.buyer ?? "Buyer not disclosed")} · ${escapeHtml(state(n))}</span></li>`).join("");
  const unsubscribeUrl = abs(`/alerts/unsubscribe?token=${encodeURIComponent(subscription.unsubscribe_token)}`);
  const answer = await postEmail(env, { to: subscription.email, subject: `${notices.length} new matching public tender${notices.length === 1 ? "" : "s"}`,
    html: emailLayout("New tenders matching your search", `<p>Your search: ${escapeHtml(words)}</p><ul style="padding-left:20px">${list}</ul><p><a href="${escapeHtml(searchUrl)}" style="color:#a54124">${more > 0 ? `${more} more in this search` : "Open this search"}</a></p><p><a href="${unsubscribeUrl}" style="color:#a54124">Unsubscribe from this alert</a></p>`),
    text: `Your search: ${words}\n\n${notices.map((n) => `${n.title}\n${abs(`/tenders/${n.source}/${encodeURIComponent(n.noticeId)}`)}`).join("\n\n")}\n\n${more > 0 ? `${more} more: ` : "Open this search: "}${searchUrl}\n\nUnsubscribe: ${unsubscribeUrl}`,
    // Mail programs show their own unsubscribe button for these (RFC 8058).
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
  if (answer === "accepted") return "sent";
  // Refused for certain: the notices come again tomorrow. After "unknown" they stay noted, since the email may have arrived.
  if (answer === "refused") await db.prepare("DELETE FROM alert_deliveries WHERE subscription_id = ? AND sent_at = ?").bind(subscription.id, now).run();
  return "failed";
}

export async function dbOrThrow(db?: D1Database): Promise<D1Database> {
  if (!db) throw new Error("Cloudflare D1 is not configured");
  return db;
}
