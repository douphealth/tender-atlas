// @vitest-environment node
// Opening the unsubscribe link must change nothing (link checkers open it too); the button and mail programs send a POST.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Database, D1Statement } from "@/lib/procurement/store";
import { Route } from "./alerts.unsubscribe";

const bound = vi.hoisted(() => ({ DB: undefined as unknown }));
vi.mock("@/lib/cf-env", () => ({ cfBinding: (name: string) => (name === "DB" ? bound.DB : undefined), setCfEnv: () => undefined }));

class SqlStatement implements D1Statement {
  private values: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...values: unknown[]): D1Statement { this.values = values; return this; }
  async first<T>(): Promise<T | null> { return (this.db.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.db.prepare(this.sql).all(...this.values as never[]) as T[] }; }
  async run(): Promise<unknown> { return this.db.prepare(this.sql).run(...this.values as never[]); }
}
const migrations = new URL("../../migrations/", import.meta.url);
function archive(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(file, migrations), "utf8"));
  return { raw, db: { prepare: (sql) => new SqlStatement(raw, sql), batch: async (all) => { for (const s of all) await s.run(); return []; } } };
}

type Handler = (context: { request: Request }) => Promise<Response>;
const { GET, POST } = (Route.options as unknown as { server: { handlers: { GET: Handler; POST: Handler } } }).server.handlers;
// As made by routes/api/public/alerts.ts: two UUIDs, 72 characters.
const mine = "11111111-1111-4111-8111-111111111111".repeat(2);
const other = "22222222-2222-4222-8222-222222222222".repeat(2);
const link = (token?: string) => `https://tenderatlas.shop/alerts/unsubscribe${token === undefined ? "" : `?token=${encodeURIComponent(token)}`}`;
const open = (token?: string) => GET({ request: new Request(link(token)) });
const press = (token?: string) => POST({ request: new Request(link(token), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" }) });
/** What a mail program sends by itself (RFC 8058): no Origin, no cookies. */
const oneClick = (token?: string) => POST({ request: new Request(link(token), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" }) });

let raw: DatabaseSync;
const left = () => ({
  alerts: raw.prepare("SELECT id FROM alert_subscriptions ORDER BY id").all().map((r) => r["id"]),
  deliveries: raw.prepare("SELECT subscription_id || ' ' || notice_id AS d FROM alert_deliveries ORDER BY d").all().map((r) => r["d"]),
});
const everything = { alerts: ["mine", "other"], deliveries: ["mine ted:1-2026", "mine ted:2-2026", "other ted:1-2026"] };

beforeEach(() => {
  const made = archive();
  raw = made.raw;
  bound.DB = made.db;
  const alert = raw.prepare("INSERT INTO alert_subscriptions (id, email, query, verified, verify_token_hash, unsubscribe_token_hash, unsubscribe_token, created_at) VALUES (?, ?, '{\"q\":\"road\"}', 1, 'a', 'b', ?, '2026-12-01T00:00:00.000Z')");
  alert.run("mine", "mine@example.org", mine);
  alert.run("other", "other@example.org", other);
  const delivery = raw.prepare("INSERT INTO alert_deliveries (subscription_id, notice_id, sent_at) VALUES (?, ?, '2026-12-02T06:20:00.000Z')");
  for (const [alertId, notice] of [["mine", "ted:1-2026"], ["mine", "ted:2-2026"], ["other", "ted:1-2026"]] as const) delivery.run(alertId, notice);
});

describe("unsubscribe link", () => {
  it("only asks when it is opened, however often", async () => {
    for (let i = 0; i < 3; i++) {
      const response = await open(mine);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain("Stop this alert?");
      expect(html).toMatch(/<form method="post"><button type="submit"[^>]*>Stop this alert<\/button><\/form>/); // no action: it posts to the link itself
      expect(html).not.toContain("has been removed");
    }
    expect(left()).toEqual(everything);
  });

  it.each([["the button of the page", press], ["the button of a mail program", oneClick]])("deletes this alert and its history, and nobody else's, with %s", async (_, send) => {
    const response = await send(mine);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Alert removed");
    expect(left()).toEqual({ alerts: ["other"], deliveries: ["other ted:1-2026"] });
  });

  it("says that the alert is removed when it is asked again, and deletes nothing more", async () => {
    await oneClick(mine);
    for (const again of [oneClick, press, open]) {
      const response = await again(mine);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain("Alert removed");
      expect(html).not.toContain("<form");
    }
    expect(left()).toEqual({ alerts: ["other"], deliveries: ["other ted:1-2026"] });
  });

  it.each([["missing", undefined], ["empty", ""], ["too short", mine.slice(0, 39)], ["too long", mine + mine]])("calls a %s token invalid", async (_, token) => {
    for (const ask of [open, press, oneClick]) {
      const html = await (await ask(token)).text();
      expect(html).toContain("This unsubscribe link is invalid.");
      expect(html).not.toContain("<form");
    }
    expect(left()).toEqual(everything);
  });

  it("does not claim that an alert is removed when there is no database", async () => {
    bound.DB = undefined;
    for (const ask of [open, oneClick]) expect(await (await ask(mine)).text()).toContain("This unsubscribe link is invalid.");
  });

  it("never writes the token into the page", async () => {
    const markup = `"><script>alert(1)</script>${"x".repeat(30)}`;
    for (const token of [mine, markup, "short<b>", `${mine}${markup}`]) {
      for (const ask of [open, oneClick, open]) {
        const html = await (await ask(token)).text();
        expect(html).not.toContain(token);
        expect(html).not.toContain(encodeURIComponent(token));
        expect(html).not.toContain("<script");
      }
    }
  });

  it("is kept neither by caches nor by search engines", async () => {
    for (const response of [await open(mine), await open("short"), await oneClick(mine), await open(mine)]) {
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(await response.text()).toContain('<meta name="robots" content="noindex">');
    }
  });
});
