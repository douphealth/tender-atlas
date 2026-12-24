import { cfBinding } from "@/lib/cf-env";
// Separate entry for Cloudflare scheduled events; no browser module imports this file.
import type { AtlasEnv } from "./procurement/store";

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

export async function sendDueAlerts(env: AtlasEnv) {
  const { sendDueAlerts: send } = await import("./notifications");
  const environment: AtlasEnv = { ...env, DB: env.DB ?? (cfBinding("DB") as unknown as AtlasEnv["DB"]), RESEND_API_KEY: env.RESEND_API_KEY ?? process.env["RESEND_API_KEY"], NOTIFICATION_FROM_EMAIL: env.NOTIFICATION_FROM_EMAIL ?? process.env["NOTIFICATION_FROM_EMAIL"] };
  return send(environment);
}
