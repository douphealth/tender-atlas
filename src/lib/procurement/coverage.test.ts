// @vitest-environment node
// What the site says about its own coverage, and the ways around the gaps of the archive.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendDueAlerts } from "@/lib/notifications";
import { sendDailyAlerts, sendDueAlerts as sendScheduledAlerts } from "@/lib/scheduled";
import { pageHead } from "@/lib/seo";
import { COUNTRIES, CPV_DIVISIONS, cpvShortName, inSentence } from "./catalog";
import { plainCode } from "./codes";
import { describeSearch, searchHints, searchPath } from "./describe";
import { boampCpv, collect, cpvPrefix, normalize, parseSearch, readCpv, type Notice, type SearchResult } from "./sources";
import { greekForms, searchPublishers, searchWithStore, SITEMAP_NOTICES, storedSearch, upsertNotices, type D1Database, type D1Statement } from "./store";

// Both states of the switch are tested, whichever one is set.
const daily = vi.hoisted(() => ({ on: true }));
vi.mock("@/lib/daily-alerts", async (original) => ({ ...(await original<object>()), get DAILY_ALERTS_ON() { return daily.on; } }));

class SqlStatement implements D1Statement {
  private values: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...values: unknown[]): D1Statement { this.values = values; return this; }
  async first<T>(): Promise<T | null> { return (this.db.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.db.prepare(this.sql).all(...this.values as never[]) as T[] }; }
  async run(): Promise<unknown> { return this.db.prepare(this.sql).run(...this.values as never[]); }
}
const migrations = new URL("../../../migrations/", import.meta.url);
function archive(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(file, migrations), "utf8"));
  return { raw, db: { prepare: (sql) => new SqlStatement(raw, sql), batch: async (all) => { for (const s of all) await s.run(); return []; } } };
}
const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const invented = (x: Record<string, unknown>): Notice => normalize({
  source: "ted", title: "Invented works", buyer: "Invented authority", country: "GRC", publishedAt: day(0), deadline: day(20), cpv: ["45000000"], url: "https://example.org", ...x,
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("search", () => {
  it("finds a Greek word with or without its accent, in capitals or not", async () => {
    const { db } = archive();
    await upsertNotices(db, [
      invented({ noticeId: "1-2026", title: "ΠΑΡΟΧΗ ΥΠΗΡΕΣΙΩΝ ΚΑΘΑΡΙΣΜΟΥ ΚΤΙΡΙΩΝ" }),
      invented({ noticeId: "2-2026", title: "Υπηρεσίες καθαρισμού κτιρίων" }),
      invented({ noticeId: "3-2026", title: "Προμήθεια καυσίμων" }),
    ]);
    for (const q of ["καθαρισμού", "καθαρισμου", "ΚΑΘΑΡΙΣΜΟΥ", "ΚΑΘΑΡΙΣΜΟΎ", "υπηρεσί καθαρισμού", "καθαρισμ"]) expect([q, (await storedSearch(parseSearch({ q }), db))?.total]).toEqual([q, 2]);
    expect((await storedSearch(parseSearch({ q: "καυσίμων" }), db))?.total).toBe(1);
    expect(greekForms("roads")).toEqual(["roads"]);
  });

  it("keeps only notices that can still be bid for when asked", async () => {
    const { db } = archive();
    await upsertNotices(db, [
      invented({ noticeId: "1-2026" }), invented({ noticeId: "2-2026", deadline: day(-2) }), invented({ noticeId: "3-2026", deadline: null }),
      invented({ source: "uk", noticeId: "ocds-1", country: "GBR", status: "awarded" }), invented({ noticeId: "4-2026", deadline: day(0) }),
    ]);
    expect((await storedSearch(parseSearch({ deadline: "open" }), db))?.items.map((n) => n.noticeId).sort()).toEqual(["1-2026", "4-2026"]);
  });

  it("puts the first deadline first when near deadlines are asked for", async () => {
    const { db } = archive();
    await upsertNotices(db, [invented({ noticeId: "1-2026", title: "Invented A", deadline: day(6) }), invented({ noticeId: "2-2026", title: "Invented B", deadline: day(1), publishedAt: day(-9) }), invented({ noticeId: "3-2026", title: "Invented C", deadline: day(4) })]);
    expect((await storedSearch(parseSearch({ deadline: "7d" }), db))?.items.map((n) => n.noticeId)).toEqual(["2-2026", "3-2026", "1-2026"]);
  });

  it("reads a CPV code the way people type it, and says when it cannot", () => {
    expect(["72", "72000000", "72000000-5", " 4521 "].map(readCpv)).toEqual(["72000000-5", "72000000-5", "72000000-5", "45210000-2"]);
    expect(["7", "72000000-1", "roads", "123456789"].map(readCpv)).toEqual([null, null, null, null]);
    expect([["03", "03"], ["70", "70"], ["4521", "4521"]].map(([typed]) => cpvPrefix(readCpv(typed!)!))).toEqual(["03", "70", "4521"]);
    expect(searchHints({ cpv: "72000000-1" }, parseSearch({ cpv: "72000000-1" }))[0]).toMatch(/not a valid CPV code/);
    expect(searchHints({ q: "%%" }, parseSearch({}))[0]).toMatch(/no letters or numbers/);
    expect(searchHints({ minValueEur: 5, maxValueEur: 1 }, parseSearch({}))[0]).toMatch(/higher than the maximum/);
    expect(searchHints({ q: "δρόμοι", cpv: "45" }, parseSearch({ cpv: "45" }))).toEqual([]);
  });

  it("names a search in words and links to it", () => {
    expect(describeSearch({ q: "roads", country: "GRC", cpv: "45000000", deadline: "open", minValueEur: 100000 })).toBe("“roads” · Greece · CPV 45000000 · still open · from €100,000");
    expect(describeSearch(parseSearch({}))).toBe("all new notices");
    expect(searchPath({ q: "road & rail", country: "GRC" })).toBe("/tenders?q=road+%26+rail&country=GRC");
    expect(searchPath({ q: "" })).toBe("/tenders");
  });
});

describe("what is said about the publishers", () => {
  it("does not report the US as answered while the SAM.gov key is missing", async () => {
    const { db } = archive();
    await upsertNotices(db, [invented({ noticeId: "1-2026" })]);
    expect((await searchWithStore(parseSearch({}), { DB: db })).health.sam?.status).toBe("not-configured");
    expect((await searchWithStore(parseSearch({}), { DB: db, SAM_GOV_API_KEY: "test" })).health.sam?.status).toBe("ok");
  });

  it("asks the publishers themselves, with UK notices from the archive, and counts only what it knows", async () => {
    const { db } = archive();
    await upsertNotices(db, [invented({ source: "uk", noticeId: "ocds-1", country: "GBR", title: "Invented road maintenance" })]);
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(new URL(url).hostname);
      if (url.includes("ted.europa.eu")) return Response.json({ totalNoticeCount: 120, notices: [{ "publication-number": "9-2026", "publication-date": day(0), "notice-title": "Invented road maintenance" }] });
      if (url.includes("worldbank")) return Response.json({ total: "431034", procnotices: [] });
      if (url.includes("boamp")) return Response.json({ total_count: 0, results: [] });
      return Response.json({ content: [], totalElements: 0 });
    }));
    const found = await searchPublishers(parseSearch({ q: "road" }), { DB: db });
    expect(found.items.map((n) => n.source).sort()).toEqual(["ted", "uk"]);
    expect(asked).not.toContain("www.find-tender.service.gov.uk");
    expect(found).toMatchObject({ storage: "live", hasNext: true, health: { ted: { total: 120 }, wb: { total: null }, sam: { status: "not-configured" } } });
    expect(found.health.uk).toMatchObject({ status: "ok", count: 1, coverage: "TenderAtlas archive" });
    expect(found.total).toBeUndefined(); // 431,034 is every World Bank notice since the start, not a number of matches
  });

  it("takes French and Greek notices from the archive when asked by CPV, which those registers cannot search", async () => {
    const { db } = archive();
    await upsertNotices(db, [invented({ source: "fr", noticeId: "26-1", country: "FRA", cpv: ["45233141"] }), invented({ source: "gr", noticeId: "26PROC1", cpv: ["45233141"], buyer: "Invented municipality" })]);
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(new URL(url).hostname); return Response.json({ totalNoticeCount: 0, notices: [] }); }));
    const found = await searchPublishers(parseSearch({ cpv: "45" }), { DB: db });
    expect(found.items.map((n) => n.source).sort()).toEqual(["fr", "gr"]);
    expect(asked).toEqual(["api.ted.europa.eu"]);
    expect(found).toMatchObject({ total: 2, hasNext: false });
  });

  it("reads the CPV codes a BOAMP notice names, main code first, in both of its forms", () => {
    const european = JSON.stringify({ EFORMS: { ContractNotice: { "cac:ProcurementProject": { "cac:MainCommodityClassification": { "cbc:ItemClassificationCode": { "@listName": "cpv", "#text": "41110000" } }, "cac:AdditionalCommodityClassification": [{ "cbc:ItemClassificationCode": { "@listName": "cpv", "#text": "65111000" } }] }, "cbc:ID": "12345678" } } });
    expect(boampCpv(european)).toEqual(["41110000", "65111000"]);
    expect(boampCpv(JSON.stringify({ FNSimple: { initial: { natureMarche: { codeCPV: { objetPrincipal: { classPrincipale: "45233141" } } } } } }))).toEqual(["45233141"]);
    expect([boampCpv(undefined), boampCpv("{}")]).toEqual([[], []]);
  });

  it("treats the Greek register's 404 as no match, and asks again when it drops the connection", async () => {
    const answer = vi.fn(async () => Response.json({ message: "No notices found for the given criteria" }, { status: 404 }));
    vi.stubGlobal("fetch", answer);
    expect((await collect(parseSearch({ q: "nothing" }), {}, ["gr"])).health.gr).toMatchObject({ status: "ok", count: 0, total: 0 });
    answer.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect((await collect(parseSearch({ q: "nothing" }), {}, ["gr"])).health.gr?.status).toBe("ok");
    expect(answer).toHaveBeenCalledTimes(3);
  });

  it("gives TED codes their official names and never guesses one", () => {
    expect(plainCode("ted", "procedure", "neg-w-call")).toMatch(/^Negotiated with prior publication/);
    expect(plainCode("ted", "noticeType", "cn-standard")).toBe("Contract or concession notice – standard regime");
    expect(plainCode("ted", "procedure", "new-code")).toBe("new-code");
    expect(plainCode("fr", "procedure", "Procédure Ouverte")).toBe("Procédure Ouverte");
    expect(plainCode("gr", "procedure", null)).toBeNull();
  });

  it("keeps the titles of all listing pages short and different", () => {
    const titles = CPV_DIVISIONS.flatMap((d) => [`CPV code ${d.code}: ${cpvShortName(d.code)} tenders`, ...COUNTRIES.map((c) => `${cpvShortName(d.code)} tenders in ${c.name}`)]);
    expect(new Set(titles).size).toBe(titles.length);
    const shown = titles.map((title) => (pageHead({ title, description: "", path: "/" }).meta[0] as { title: string }).title);
    expect(Math.max(...shown.map((t) => t.length))).toBeLessThanOrEqual(70);
    expect(inSentence("IT services")).toBe("IT services");
    expect(inSentence("Construction work")).toBe("construction work");
  });

  it("leaves room in the sitemap for the listing pages", () => {
    expect(SITEMAP_NOTICES + 9 + COUNTRIES.length + CPV_DIVISIONS.length * (COUNTRIES.length + 1)).toBeLessThanOrEqual(50_000);
  });

  it("cannot be closed early by a notice text inside the structured data", () => {
    const head = pageHead({ title: "T", description: "", path: "/", jsonLd: { name: "</script><b>" } });
    expect(head.scripts[0]!.children).not.toContain("<");
    expect(JSON.parse(head.scripts[0]!.children)).toEqual({ name: "</script><b>" });
  });
});

describe("daily alerts", () => {
  const settings = { RESEND_API_KEY: "test", NOTIFICATION_FROM_EMAIL: "TenderAtlas <alerts@example.org>" };
  const subscribe = (raw: DatabaseSync, id: string, query: object, verified = 1) => raw.prepare("INSERT INTO alert_subscriptions (id, email, query, verified, verify_token_hash, unsubscribe_token_hash, unsubscribe_token, created_at) VALUES (?, ?, ?, ?, 'a', 'b', 'token', ?)")
    .run(id, `${id}@example.org`, JSON.stringify(query), verified, new Date().toISOString());
  const none = async (): Promise<SearchResult> => ({ items: [], health: {}, fetchedAt: "", durationMs: 0, params: parseSearch({}) });
  function mailbox() {
    const sent: { to: string[]; subject: string; text: string; html: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ id: "1" }); }));
    return sent;
  }

  it("also sends matches that only the publisher has, open calls first, and each once", async () => {
    const { db, raw } = archive();
    subscribe(raw, "reader", { q: "road", days: 7 });
    subscribe(raw, "unconfirmed", { q: "road" }, 0);
    await upsertNotices(db, [invented({ source: "uk", noticeId: "ocds-1", country: "GBR", title: "Invented road award", status: "awarded" })]);
    const ask = vi.fn(async () => ({ ...(await none()), items: [invented({ noticeId: "9-2026", title: "Invented road repair", publishedAt: day(-1) })] }));
    const sent = mailbox();
    expect(await sendDueAlerts({ DB: db, ...settings }, ask)).toEqual({ sent: 1, subscriptions: 1 });
    expect(sent.map((m) => m.to)).toEqual([["reader@example.org"]]);
    expect(sent[0]!.subject).toBe("2 new matching public tenders");
    expect(sent[0]!.text.indexOf("road repair")).toBeLessThan(sent[0]!.text.indexOf("road award"));
    expect(sent[0]!.text).toContain("Your search: “road”");
    expect(sent[0]!.html).toContain("https://tenderatlas.shop/tenders?q=road");
    expect(await sendDueAlerts({ DB: db, ...settings }, ask)).toEqual({ sent: 0, subscriptions: 1 });
  });

  it("says how many more matches there are than the email names", async () => {
    const { db, raw } = archive();
    subscribe(raw, "reader", { q: "invented" });
    await upsertNotices(db, Array.from({ length: 23 }, (_, i) => invented({ noticeId: `${i + 1}-2026`, title: `Invented works ${i + 1}`, buyer: `Invented authority ${i}` })));
    const sent = mailbox();
    await sendDueAlerts({ DB: db, ...settings }, none);
    expect(sent[0]!.subject).toBe("20 new matching public tenders");
    expect(sent[0]!.text).toContain("3 more: https://tenderatlas.shop/tenders?q=invented");
  });

  it("sends nothing and notes nothing while the switch is off, neither with the ingest nor on a schedule", async () => {
    const { db, raw } = archive();
    subscribe(raw, "reader", { q: "invented" });
    await upsertNotices(db, [invented({})]);
    const sent = mailbox();
    const send = vi.fn(async () => ({ sent: 1, subscriptions: 1 }));
    daily.on = false;
    try {
      expect(await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"), send)).toBeNull();
      expect(await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"))).toBeNull();
      expect(await sendScheduledAlerts({ DB: db, ...settings })).toBeNull();
    } finally { daily.on = true; }
    expect(send).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(raw.prepare("SELECT key FROM site_cache WHERE key LIKE 'alerts:%'").all()).toEqual([]);
    expect(await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"), send)).toEqual({ sent: 1, subscriptions: 1 });
  });

  it("runs once a day with the first ingest from 06:00 UTC, and again when a run broke off", async () => {
    const { db } = archive();
    const send = vi.fn(async () => ({ sent: 0, subscriptions: 0 }));
    const at = (time: string) => sendDailyAlerts({ DB: db }, new Date(time), send);
    expect(await at("2026-12-31T00:17:00Z")).toBeNull();
    send.mockRejectedValueOnce(new Error("stopped"));
    await expect(at("2026-12-31T06:17:00Z")).rejects.toThrow("stopped");
    expect(await at("2026-12-31T12:17:00Z")).toEqual({ sent: 0, subscriptions: 0 });
    expect(await at("2026-12-31T18:17:00Z")).toBeNull();
    expect(await at("2027-01-01T07:40:00Z")).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
  });
});
