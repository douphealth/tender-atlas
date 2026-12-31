// @vitest-environment node
// An email alert from the sign-up to its end: who confirms it, which links stop it, and who is written to when requests overlap.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERTS_PER_PART, sendAlertPart, tokenHash, type AlertProgress } from "@/lib/notifications";
import { normalize, parseSearch, type Notice, type SearchResult } from "@/lib/procurement/sources";
import type { D1Database, D1Statement } from "@/lib/procurement/store";
import { sendDailyAlerts } from "@/lib/scheduled";
import { Route as unsubscribeRoute } from "@/routes/alerts.unsubscribe";
import { Route as verifyRoute } from "@/routes/alerts.verify";
import { Route as signUpRoute } from "@/routes/api/public/alerts";

const bound = vi.hoisted(() => ({ DB: undefined as unknown, on: true }));
vi.mock("@/lib/cf-env", () => ({ cfBinding: (name: string) => (name === "DB" ? bound.DB : undefined), setCfEnv: () => undefined }));
vi.mock("@/lib/daily-alerts", async (original) => ({ ...(await original<object>()), get DAILY_ALERTS_ON() { return bound.on; } }));

class SqlStatement implements D1Statement {
  private values: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...values: unknown[]): D1Statement { this.values = values; return this; }
  async first<T>(): Promise<T | null> { return (this.db.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.db.prepare(this.sql).all(...this.values as never[]) as T[] }; }
  async run(): Promise<unknown> { return this.db.prepare(this.sql).run(...this.values as never[]); }
}
const migrations = new URL("../../migrations/", import.meta.url);
type Handler = (context: { request: Request }) => Promise<Response>;
const handlers = (route: { options: unknown }) => (route.options as { server: { handlers: { GET: Handler; POST: Handler } } }).server.handlers;
interface Email { to: string[]; subject: string; html: string; text: string }

let raw: DatabaseSync, db: D1Database, sent: Email[];
/** Runs while Resend has an email in its hands. */
let onEmail: () => void | Promise<void>;
beforeEach(() => {
  raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(file, migrations), "utf8"));
  const made: D1Database = { prepare: (sql) => new SqlStatement(raw, sql), batch: async (all) => { for (const s of all) await s.run(); return []; } };
  db = made; bound.DB = made; bound.on = true; sent = []; onEmail = () => undefined;
  for (const [key, value] of Object.entries({ TURNSTILE_SECRET_KEY: "test", RESEND_API_KEY: "test", NOTIFICATION_FROM_EMAIL: "TenderAtlas <alerts@example.org>" })) vi.stubEnv(key, value);
  // Resend and Turnstile only: any other address fails.
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith("https://challenges.cloudflare.com/")) return Response.json({ success: true });
    if (url !== "https://api.resend.com/emails") throw new Error(`Unexpected request to ${url}`);
    sent.push(JSON.parse(String(init.body)) as Email);
    await onEmail();
    return Response.json({ id: "1" });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const open = (url: string) => handlers(url.includes("/verify") ? verifyRoute : unsubscribeRoute).GET({ request: new Request(url) });
const press = (url: string) => handlers(url.includes("/verify") ? verifyRoute : unsubscribeRoute).POST({ request: new Request(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" }) });
const signUp = (query: object = { q: "road" }) => handlers(signUpRoute).POST({ request: new Request("https://tenderatlas.shop/api/public/alerts", { method: "POST", body: JSON.stringify({ email: "Reader@example.org", query, turnstileToken: "test", website: "" }) }) });
const linkIn = (email: Email, path: string) => email.text.match(new RegExp(`https://tenderatlas\\.shop${path}\\?token=\\S+`))![0];
const alert = () => raw.prepare("SELECT verified, unsubscribe_token AS token, created_at AS created FROM alert_subscriptions").get() as { verified: number; token: string; created: string } | undefined;

describe("the confirmation link", () => {
  it("only asks when it is opened, and confirms when the button is pressed", async () => {
    expect((await signUp()).status).toBe(201);
    const link = linkIn(sent[0]!, "/alerts/verify");
    expect(sent[0]!.html).toContain(`href="${link}"`);
    for (const body of [sent[0]!.html, sent[0]!.text]) expect(body).toContain("The alert starts when you press the button on that page.");
    for (let i = 0; i < 3; i++) { // a link checker, and then the reader
      const html = await (await open(link)).text();
      expect(html).toContain("Confirm this alert?");
      expect(html).toMatch(/<form method="post"><button type="submit"[^>]*>Confirm this alert<\/button><\/form>/);
      expect(alert()?.verified).toBe(0);
    }
    for (const ask of [press, press, open]) { // again, and once it is confirmed: nothing left to ask
      const html = await (await ask(link)).text();
      expect(html).toContain("Alert confirmed");
      expect(html).toContain("If today&#39;s emails have already gone out, yours start tomorrow.");
      expect(html).not.toContain("<form");
      expect(alert()?.verified).toBe(1);
    }
  });

  it("confirms nothing with a wrong, short or replaced link", async () => {
    await signUp();
    const old = linkIn(sent[0]!, "/alerts/verify");
    await signUp();
    for (const ask of [open, press]) {
      for (const [link, says] of [[old, "has already been replaced"], [`${old}x`, "has already been replaced"], ["https://tenderatlas.shop/alerts/verify?token=short", "Link unavailable"], ["https://tenderatlas.shop/alerts/verify", "Link unavailable"]] as const) {
        const html = await (await ask(link)).text();
        expect(html).toContain(says);
        expect(html).not.toContain("<form");
      }
    }
    expect(alert()?.verified).toBe(0);
  });

  it("promises no emails while the switch is off", async () => {
    bound.on = false;
    await signUp();
    const link = linkIn(sent[0]!, "/alerts/verify");
    for (const text of [sent[0]!.html, sent[0]!.text, await (await open(link)).text(), await (await press(link)).text()]) {
      expect(text).toContain("Daily emails have not started yet.");
      expect(text).not.toContain("one email a day");
    }
  });
});

describe("the same search asked for again", () => {
  it("leaves a confirmed alert as it is, so that nobody can pause somebody else's", async () => {
    await signUp();
    await press(linkIn(sent[0]!, "/alerts/verify"));
    raw.exec("UPDATE alert_subscriptions SET created_at = '2026-11-01T00:00:00.000Z'");
    const before = alert();
    expect((await signUp()).status).toBe(201);
    expect(alert()).toEqual(before);
    expect(before?.verified).toBe(1);
    for (const ask of [open, press]) { // the new link has nothing left to ask
      const html = await (await ask(linkIn(sent[1]!, "/alerts/verify"))).text();
      expect(html).toContain("Alert confirmed");
      expect(html).not.toContain("<form");
    }
    expect(alert()).toEqual(before);
  });

  it("confirms an alert that was still waiting with the new link", async () => {
    await signUp();
    await signUp();
    expect(raw.prepare("SELECT COUNT(*) AS n FROM alert_subscriptions").get()?.["n"]).toBe(1);
    expect(await (await open(linkIn(sent[1]!, "/alerts/verify"))).text()).toContain("Confirm this alert?");
    expect(alert()?.verified).toBe(0);
    expect(await (await press(linkIn(sent[1]!, "/alerts/verify"))).text()).toContain("Alert confirmed");
    expect(alert()?.verified).toBe(1);
  });

  it("can still be stopped by the link of an earlier email", async () => {
    await signUp();
    await press(linkIn(sent[0]!, "/alerts/verify"));
    const earlier = `https://tenderatlas.shop/alerts/unsubscribe?token=${alert()!.token}`;
    await signUp();
    await press(linkIn(sent[1]!, "/alerts/verify"));
    expect(await (await press(earlier)).text()).toContain("Alert removed");
    expect(alert()).toBeUndefined();
  });
});
describe("a run", () => {
  const env = { RESEND_API_KEY: "test", NOTIFICATION_FROM_EMAIL: "TenderAtlas <alerts@example.org>" };
  const today = () => new Date().toISOString().slice(0, 10);
  const invented = (id: string): Notice => normalize({ source: "ted", noticeId: id, title: `Invented works ${id}`, buyer: `Invented authority ${id}`, country: "GRC", publishedAt: today(), deadline: "2099-01-01", cpv: [], url: "https://example.org" });
  let published: () => Notice[];
  const ask = async (): Promise<SearchResult> => ({ items: published(), health: { ted: { status: "ok", count: published().length } }, fetchedAt: "", durationMs: 0, params: parseSearch({}) });
  const token = (id: string) => id.padEnd(72, "0");
  const subscribe = async (count: number) => {
    for (let n = 1; n <= count; n++) raw.prepare("INSERT INTO alert_subscriptions (id, email, query, verified, verify_token_hash, unsubscribe_token_hash, unsubscribe_token, created_at) VALUES (?, ?, ?, 1, ?, 'b', ?, ?)")
      .run(`r${n}`, `r${n}@example.org`, `{"q":"word${n}"}`, await tokenHash(token(`v${n}`)), token(`r${n}`), new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString());
  };
  const newDay: AlertProgress = { day: "2026-12-31", created: "", id: "", sent: 0, failed: 0 };
  const part = () => sendAlertPart({ DB: db, ...env }, newDay, async () => undefined, ask);
  const readers = () => sent.map((m) => m.to.join().replace("@example.org", ""));
  const deliveries = () => raw.prepare("SELECT subscription_id || ' ' || notice_id AS d FROM alert_deliveries ORDER BY d").all().map((r) => r["d"]);
  beforeEach(() => { published = () => [invented("1-2026")]; });

  it("writes to nobody who stopped the alert after the run had read the list, and keeps no trace of them", async () => {
    await subscribe(2);
    onEmail = async () => { onEmail = () => undefined; await press(`https://tenderatlas.shop/alerts/unsubscribe?token=${token("r2")}`); };
    expect(await part()).toEqual({ sent: 1, failed: 0, more: false });
    expect(readers()).toEqual(["r1"]);
    expect(deliveries()).toEqual(["r1 ted:1-2026"]);
  });

  it("writes once to each reader when two requests work on the same alerts", async () => {
    await subscribe(ALERTS_PER_PART);
    const reports = await Promise.all([part(), part()]);
    expect(readers().sort()).toEqual(Array.from({ length: ALERTS_PER_PART }, (_, i) => `r${i + 1}`));
    expect(reports.map((r) => r.sent + r.failed).reduce((a, b) => a + b)).toBe(ALERTS_PER_PART);
  });

  it("names only the notices that no other request has just noted", async () => {
    await subscribe(1);
    published = () => [invented("1-2026"), invented("2-2026")];
    // The other request notes the first one after this one has read what was sent.
    const late: D1Database = { batch: (all) => db.batch(all), prepare: (sql) => { if (sql.startsWith("INSERT OR IGNORE INTO alert_deliveries")) raw.exec("INSERT INTO alert_deliveries VALUES ('r1', 'ted:1-2026', 'x')"); return db.prepare(sql); } };
    await sendAlertPart({ DB: late, ...env }, newDay, async () => undefined, ask);
    expect(sent.map((m) => m.subject)).toEqual(["1 new matching public tender"]);
    expect(sent[0]!.text).toContain("/tenders/ted/2-2026");
    expect(sent[0]!.text).not.toContain("/tenders/ted/1-2026");
  });

  it("counts an alert that ended its request as failed for the rest of the day", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T06:17:00Z") });
    await subscribe(2);
    let ends = true;
    const run = () => sendDailyAlerts({ DB: db, ...env }, new Date(), (e, progress, note) => sendAlertPart(e, progress, async (next) => { await note(next); if (ends) { ends = false; throw new Error("error 1102"); } }, ask));
    await expect(run()).rejects.toThrow("1102");
    expect(await run()).toEqual({ sent: 1, failed: 1, more: false });
    expect(readers()).toEqual(["r2"]);
  });

  describe("at the limit of 80 emails", () => {
    const day = async (date: string) => {
      vi.setSystemTime(new Date(`${date}T06:17:00Z`));
      const before = sent.length;
      let report;
      do report = await sendDailyAlerts({ DB: db, ...env }, new Date(), (e, progress, note) => sendAlertPart(e, progress, note, ask)); while (report?.more);
      return { report, went: readers().slice(before) };
    };
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `r${from + i}`);
    beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); published = () => [invented(`${today().replaceAll("-", "")}-2026`)]; });

    it("goes on the next day after the last alert handled, and the day after from the first again", async () => {
      await subscribe(85);
      expect(await day("2026-12-31")).toEqual({ report: { sent: 80, failed: 0, more: false, held: true }, went: range(1, 80) });
      expect(await day("2026-12-31")).toEqual({ report: null, went: [] });
      expect(await day("2027-01-01")).toEqual({ report: { sent: 5, failed: 0, more: false }, went: range(81, 85) });
      expect((await day("2027-01-02")).went).toEqual(range(1, 80));
    }, 20_000);

    it("begins with the first alert again even when everybody who had to wait has left", async () => {
      await subscribe(82);
      await day("2026-12-31");
      raw.exec("DELETE FROM alert_subscriptions WHERE id IN ('r81', 'r82')");
      expect(await day("2027-01-01")).toEqual({ report: { sent: 0, failed: 0, more: false }, went: [] });
      expect((await day("2027-01-02")).went).toEqual(range(1, 80));
    }, 20_000);
  });
});
