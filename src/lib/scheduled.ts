import { cfBinding } from "@/lib/cf-env";
import { ALERTS_FROM_UTC_HOUR, DAILY_ALERTS_ON } from "@/lib/daily-alerts";
// Separate entry for Cloudflare scheduled events; no browser module imports this file.
import type { AtlasEnv } from "./procurement/store";
import type { AlertProgress, AlertReport } from "./notifications";

export async function ingestIncremental(env: AtlasEnv) {
  const { ingestIncremental: ingest } = await import("./procurement/store");
  const environment: AtlasEnv = { ...env, DB: env.DB ?? (cfBinding("DB") as unknown as AtlasEnv["DB"]), SAM_GOV_API_KEY: env.SAM_GOV_API_KEY ?? process.env["SAM_GOV_API_KEY"] };
  return ingest(environment);
}

/**
 * Rebuilds what is kept between ingests: the sitemap, then the listing pages and ranked buyers, all from one read of
 * the last 30 days. Reports instead of throwing: the ingest itself succeeded, and each part works without the other.
 */
export async function refreshStored(env: AtlasEnv): Promise<{ sitemap: { urls: number } | { error: string }; lists: { stored: number } | { error: string } }> {
  const db = env.DB ?? (cfBinding("DB") as unknown as AtlasEnv["DB"]);
  if (!db) { const missing = { error: "Cloudflare D1 is not configured" }; return { sitemap: missing, lists: missing }; }
  const failed = (what: string, error: unknown) => {
    console.error(`${what} rebuild after ingest failed`, error);
    return { error: error instanceof Error ? error.message.slice(0, 120) : `${what} rebuild failed` };
  };
  const [{ rebuildSitemap }, { rebuildLists }, { readWindow }] = await Promise.all([import("./procurement/sitemap"), import("./procurement/store"), import("./procurement/lists")]);
  const window = await readWindow(db).catch(() => undefined); // each part then reads it itself, and reports its own failure
  return {
    sitemap: await rebuildSitemap(db, window).then((doc) => ({ urls: doc.urls }), (error) => failed("Sitemap", error)),
    lists: await rebuildLists(db, window).then((stored) => ({ stored }), (error) => failed("Listing pages", error)),
  };
}

const DONE_KEY = "alerts:last-day";
const PROGRESS_KEY = "alerts:progress";
type SendPart = (env: AtlasEnv, progress: AlertProgress, note: (progress: AlertProgress) => Promise<void>) => Promise<AlertReport>;
/**
 * The next part of the day's alert emails, from 04:00 UTC on. The GitHub workflow asks again while the report says
 * `more` (Cloudflare Pages has no cron triggers, and one request may do too little for all alerts). Null when nothing
 * is due, and always while DAILY_ALERTS_ON is false. The day is noted when its last alert was handled: a day that breaks
 * off goes on with the next run, from where it stopped. A day begins with the first alert, except after a day that ended
 * at the limit of emails: it then goes on after the last alert handled, so that the newest alerts have their turn too.
 */
export async function sendDailyAlerts(env: AtlasEnv, now = new Date(), send: SendPart = sendPart): Promise<AlertReport | null> {
  if (!DAILY_ALERTS_ON) return null;
  const db = env.DB ?? (cfBinding("DB") as unknown as AtlasEnv["DB"]);
  if (!db || now.getUTCHours() < ALERTS_FROM_UTC_HOUR) return null;
  const day = now.toISOString().slice(0, 10);
  const save = async (key: string, value: string) => {
    await db.prepare("INSERT INTO site_cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(key, value, now.toISOString()).run();
  };
  const kept = (await db.prepare("SELECT key, value FROM site_cache WHERE key IN (?, ?)").bind(DONE_KEY, PROGRESS_KEY).all<{ key: string; value: string }>()).results;
  const value = (key: string) => kept.find((row) => row.key === key)?.value;
  const done = value(DONE_KEY);
  if (done === day) return null;
  const last = JSON.parse(value(PROGRESS_KEY) ?? "null") as AlertProgress | null;
  // Only when the held day is the last finished one: a later day without a single alert leaves no progress of its own.
  const from = last?.held && last.day === done ? last : { created: "", id: "" };
  const start = last?.day === day ? last : { day, created: from.created, id: from.id, sent: 0, failed: 0 };
  const report = await send(env, start, (progress) => save(PROGRESS_KEY, JSON.stringify(progress)));
  if (!report.more) await save(DONE_KEY, day);
  return report;
}

const sendPart: SendPart = async (env, progress, note) => {
  const { sendAlertPart: send } = await import("./notifications");
  const environment: AtlasEnv = { ...env, DB: env.DB ?? (cfBinding("DB") as unknown as AtlasEnv["DB"]), RESEND_API_KEY: env.RESEND_API_KEY ?? process.env["RESEND_API_KEY"], NOTIFICATION_FROM_EMAIL: env.NOTIFICATION_FROM_EMAIL ?? process.env["NOTIFICATION_FROM_EMAIL"] };
  return send(environment, progress, note);
};
