// @vitest-environment node
// What the site says about its own coverage, and the ways around the gaps of the archive.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCfEnv } from "@/lib/cf-env";
import { ALERTS_PER_PART, EMAILS_PER_DAY, sendAlertPart, type AlertProgress, type AlertReport } from "@/lib/notifications";
import { sendDailyAlerts } from "@/lib/scheduled";
import { pageHead } from "@/lib/seo";
import { Route as ingestRoute } from "@/routes/api/public/ingest";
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
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); setCfEnv({}); });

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
  const RESEND = "https://api.resend.com/emails";
  const subscribe = (raw: DatabaseSync, id: string, query: object | string, verified = 1, created = new Date().toISOString()) => raw.prepare("INSERT INTO alert_subscriptions (id, email, query, verified, verify_token_hash, unsubscribe_token_hash, unsubscribe_token, created_at) VALUES (?, ?, ?, ?, 'a', 'b', ?, ?)")
    .run(id, `${id}@example.org`, typeof query === "string" ? query : JSON.stringify(query), verified, `token-of-${id}`, created);
  /** Both publishers answered and have nothing. */
  const none = async (): Promise<SearchResult> => ({ items: [], health: { ted: { status: "ok", count: 0 }, gr: { status: "ok", count: 0 } }, fetchedAt: "", durationMs: 0, params: parseSearch({}) });
  interface Email { to: string[]; subject: string; text: string; html: string; headers: Record<string, string> }
  const delivered = () => Response.json({ id: "1" });
  /** Stands in for the email service, and for nothing else: any other address fails. */
  function mailbox(answer: (email: Email) => Response | Promise<Response> = delivered, keys: string[] = []) {
    const sent: Email[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url !== RESEND) throw new Error(`Unexpected request to ${url}`);
      const email = JSON.parse(String(init.body)) as Email;
      sent.push(email);
      keys.push((init.headers as Record<string, string>)["Idempotency-Key"] ?? "none");
      return answer(email);
    }));
    return sent;
  }
  const readers = (sent: Email[]) => sent.map((m) => m.to.join().replace("@example.org", ""));
  const newDay: AlertProgress = { day: "2026-12-31", created: "", id: "", sent: 0, failed: 0 };
  /** The first part of a new day, and the alerts it went through. */
  async function firstPart(db: D1Database, ask: typeof collect): Promise<AlertReport & { went: string[] }> {
    const went: string[] = [];
    return { ...(await sendAlertPart({ DB: db, ...settings }, newDay, async (progress) => { went.push(progress.id); }, ask)), went };
  }
  /** Both files together, as the endpoint runs them, at any moment of any day. Only the publishers' answer is invented. */
  function service(publishers: () => Notice[] = () => [invented({ noticeId: "9-2026" })], wrap = (db: D1Database) => db) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, raw } = archive();
    const env = { DB: wrap(db), ...settings };
    const ask = async () => ({ ...(await none()), items: publishers() });
    const at = (time: string) => { vi.setSystemTime(new Date(time)); return sendDailyAlerts(env, new Date(), (e, progress, note) => sendAlertPart(e, progress, note, ask)); };
    /** Asks again until no alerts are left, as the workflow does. The last answer has the day's totals. */
    const wholeDay = async (time: string) => { let report = await at(time); while (report?.more) report = await at(time); return report; };
    const deliveries = () => (raw.prepare("SELECT subscription_id || ' ' || notice_id AS d FROM alert_deliveries ORDER BY d").all() as { d: string }[]).map((row) => row.d);
    const startAt = (progress: AlertProgress) => raw.prepare("INSERT INTO site_cache (key, value, updated_at) VALUES ('alerts:progress', ?, '')").run(JSON.stringify(progress));
    return { raw, at, wholeDay, deliveries, startAt };
  }
  const nth = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;

  it("also sends matches that only the publisher has, open calls first, and each once", async () => {
    const { db, raw } = archive();
    subscribe(raw, "reader", { q: "road", days: 7 });
    subscribe(raw, "unconfirmed", { q: "road" }, 0);
    await upsertNotices(db, [invented({ source: "uk", noticeId: "ocds-1", country: "GBR", title: "Invented road award", status: "awarded" })]);
    const ask = vi.fn(async () => ({ ...(await none()), items: [invented({ noticeId: "9-2026", title: "Invented road repair", publishedAt: day(-1) })] }));
    const sent = mailbox();
    expect(await firstPart(db, ask)).toEqual({ sent: 1, failed: 0, more: false, went: ["reader"] });
    expect(sent.map((m) => m.to)).toEqual([["reader@example.org"]]);
    expect(sent[0]!.subject).toBe("2 new matching public tenders");
    expect(sent[0]!.text.indexOf("road repair")).toBeLessThan(sent[0]!.text.indexOf("road award"));
    expect(sent[0]!.text).toContain("Your search: “road”");
    expect(sent[0]!.html).toContain("https://tenderatlas.shop/tenders?q=road");
    expect(await firstPart(db, ask)).toEqual({ sent: 0, failed: 0, more: false, went: ["reader"] });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
  });

  it("says how many more matches there are than the email names", async () => {
    const { db, raw } = archive();
    subscribe(raw, "reader", { q: "invented" });
    await upsertNotices(db, Array.from({ length: 23 }, (_, i) => invented({ noticeId: `${i + 1}-2026`, title: `Invented works ${i + 1}`, buyer: `Invented authority ${i}` })));
    const sent = mailbox();
    await firstPart(db, none);
    expect(sent[0]!.subject).toBe("20 new matching public tenders");
    expect(sent[0]!.text).toContain("3 more: https://tenderatlas.shop/tenders?q=invented");
    // Only what the email named counts as sent: the other three are in the next one.
    await firstPart(db, none);
    expect(sent.map((m) => m.subject)).toEqual(["20 new matching public tenders", "3 new matching public tenders"]);
  });

  it("sends nothing and notes nothing while the switch is off, whether the sender is given or its own", async () => {
    const { db, raw } = archive();
    subscribe(raw, "reader", { q: "invented" });
    await upsertNotices(db, [invented({})]);
    const sent = mailbox();
    const send = vi.fn(async () => ({ sent: 1, failed: 0, more: false }));
    daily.on = false;
    try {
      expect(await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"), send)).toBeNull();
      expect(await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"))).toBeNull();
    } finally { daily.on = true; }
    expect(send).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(raw.prepare("SELECT key FROM site_cache WHERE key LIKE 'alerts:%'").all()).toEqual([]);
    expect(raw.prepare("SELECT * FROM alert_deliveries").all()).toEqual([]);
    expect(await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"), send)).toEqual({ sent: 1, failed: 0, more: false });
  });

  it("runs once a day from 04:00 UTC, and goes on from where a run broke off", async () => {
    const { db } = archive();
    const seen: AlertProgress[] = [];
    let stops = true;
    const send = vi.fn(async (_env: unknown, progress: AlertProgress, note: (progress: AlertProgress) => Promise<void>) => {
      seen.push(progress);
      if (stops) { stops = false; await note({ ...progress, created: nth(5), id: "fifth", sent: 4, failed: 1 }); throw new Error("stopped"); }
      return { sent: 0, failed: 0, more: false };
    });
    const at = (time: string) => sendDailyAlerts({ DB: db }, new Date(time), send);
    expect(await at("2026-12-31T00:17:00Z")).toBeNull();
    expect(await at("2026-12-31T03:59:59Z")).toBeNull();
    await expect(at("2026-12-31T04:00:00Z")).rejects.toThrow("stopped");
    expect(await at("2026-12-31T12:17:00Z")).toEqual({ sent: 0, failed: 0, more: false });
    expect(await at("2026-12-31T18:17:00Z")).toBeNull();
    expect(await at("2027-01-01T07:40:00Z")).not.toBeNull();
    expect(seen).toEqual([newDay, { ...newDay, created: nth(5), id: "fifth", sent: 4, failed: 1 }, { ...newDay, day: "2027-01-01" }]);
  });

  it("sends with the early run of a day and never again that day, also on the day the hour moved from 06:00 to 04:00", async () => {
    const { db } = archive();
    const send = vi.fn(async () => ({ sent: 1, failed: 0, more: false }));
    const at = (time: string) => sendDailyAlerts({ DB: db }, new Date(time), send);
    // The last day under the old hour ended at 06:40; its evening run started only after midnight.
    expect(await at("2026-12-30T06:40:00Z")).not.toBeNull();
    for (const late of ["2026-12-30T14:02:00Z", "2026-12-30T21:30:00Z", "2026-12-31T02:11:00Z"]) expect(await at(late)).toBeNull();
    expect(await at("2026-12-31T05:04:00Z")).not.toBeNull();
    for (const late of ["2026-12-31T06:17:00Z", "2026-12-31T13:20:00Z", "2026-12-31T23:30:00Z", "2027-01-01T03:59:59Z"]) expect(await at(late)).toBeNull();
    expect(await at("2027-01-01T04:00:00Z")).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("handles seven alerts once each, a few to a request, and counts them over the whole day", async () => {
    const { raw, at } = service();
    for (const n of [7, 3, 1, 5, 2, 6, 4]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    const sent = mailbox();
    for (let done = ALERTS_PER_PART; done < 7; done += ALERTS_PER_PART) expect(await at("2026-12-31T06:17:00Z")).toEqual({ sent: done, failed: 0, more: true });
    expect(await at("2026-12-31T06:18:00Z")).toEqual({ sent: 7, failed: 0, more: false });
    expect(await at("2026-12-31T06:19:00Z")).toBeNull();
    expect(readers(sent)).toEqual(["r1", "r2", "r3", "r4", "r5", "r6", "r7"]);
  });

  it("neither skips nor repeats alerts made at the same moment, where one request ends and the next begins", async () => {
    const { raw, at } = service();
    for (const id of ["d", "b", "f", "e", "c"]) subscribe(raw, id, { q: id }, 1, nth(2)); // every border but the first lies between two of these
    subscribe(raw, "z", { q: "z" }, 1, nth(1));
    const order = ["z", "b", "c", "d", "e", "f"];
    const sent = mailbox();
    for (let done = ALERTS_PER_PART; ; done += ALERTS_PER_PART) {
      const report = await at("2026-12-31T06:17:00Z");
      expect(readers(sent)).toEqual(order.slice(0, done));
      expect(report?.more).toBe(done < order.length);
      if (!report?.more) break;
    }
  });

  it("takes back what a refused email would have named, so that the next day's email names it", async () => {
    const { raw, at, wholeDay, deliveries } = service();
    for (const n of [1, 2, 3, 4]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    raw.exec("INSERT INTO alert_deliveries VALUES ('r2', 'ted:1-2026', '2026-12-30T06:17:00.000Z')");
    let full = true;
    const sent = mailbox((email) => (full && email.to[0] === "r2@example.org" ? new Response("{}", { status: 429 }) : delivered()));
    expect(await wholeDay("2026-12-31T06:17:00Z")).toEqual({ sent: 3, failed: 1, more: false });
    expect(deliveries()).toEqual(["r1 ted:9-2026", "r2 ted:1-2026", "r3 ted:9-2026", "r4 ted:9-2026"]); // the earlier one stays
    expect(readers(sent)).toEqual(["r1", "r2", "r3", "r4"]);
    full = false;
    expect(await at("2026-12-31T12:17:00Z")).toBeNull();
    sent.length = 0;
    expect(await wholeDay("2027-01-01T06:17:00Z")).toEqual({ sent: 1, failed: 0, more: false });
    expect(readers(sent)).toEqual(["r2"]);
    expect(sent[0]!.text).toContain("/tenders/ted/9-2026");
  });

  it("asks once more under the same key when the connection breaks, so that Resend sees one email", async () => {
    const { raw, wholeDay, deliveries } = service();
    for (const n of [1, 2]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    const keys: string[] = [];
    const sent = mailbox(() => { if (sent.length === 1) throw new TypeError("connection lost"); return delivered(); }, keys);
    expect(await wholeDay("2026-12-31T06:17:00Z")).toEqual({ sent: 2, failed: 0, more: false });
    expect(readers(sent)).toEqual(["r1", "r1", "r2"]);
    expect(sent[1]).toEqual(sent[0]);
    expect(keys[0]).toMatch(/^[\w-]{20,}$/);
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
    expect(deliveries()).toEqual(["r1 ted:9-2026", "r2 ted:9-2026"]);
  });

  it("never repeats notices when nobody knows whether their email went out, and counts it as failed", async () => {
    let published = [invented({ noticeId: "9-2026", title: "Invented works, first" })];
    const { raw, wholeDay, deliveries } = service(() => published);
    for (const n of [1, 2]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    let broken = true;
    const sent = mailbox((email) => { if (broken && email.to[0] === "r1@example.org") throw new TypeError("connection lost"); return delivered(); });
    expect(await wholeDay("2026-12-31T06:17:00Z")).toEqual({ sent: 1, failed: 1, more: false });
    expect(readers(sent)).toEqual(["r1", "r1", "r2"]); // asked twice, not more
    expect(deliveries()).toEqual(["r1 ted:9-2026", "r2 ted:9-2026"]);
    broken = false;
    sent.length = 0;
    published = [...published, invented({ noticeId: "10-2026", title: "Invented works, second" })];
    expect(await wholeDay("2027-01-01T06:17:00Z")).toEqual({ sent: 2, failed: 0, more: false });
    for (const { text } of sent) expect([text.includes("/tenders/ted/10-2026"), text.includes("/tenders/ted/9-2026")]).toEqual([true, false]);
  });

  it("takes the notices back when the connection breaks once and the second answer is a refusal", async () => {
    const { raw, wholeDay, deliveries } = service();
    subscribe(raw, "r1", { q: "word" }, 1, nth(1));
    const sent = mailbox(() => { if (sent.length === 1) throw new TypeError("connection lost"); return new Response("{}", { status: 429 }); });
    expect(await wholeDay("2026-12-31T06:17:00Z")).toEqual({ sent: 0, failed: 1, more: false });
    expect([sent.length, deliveries()]).toEqual([2, []]);
  });

  it("counts an alert as failed when neither the archive nor a publisher answered, not when there was nothing new", async () => {
    const { db, raw } = archive(); // empty, so it cannot answer
    subscribe(raw, "r1", { q: "word" }, 1, nth(1));
    for (const [ted, gr, failed] of [[503, 503, 1], [200, 503, 0], [503, 200, 0]] as const) {
      raw.exec("DELETE FROM site_cache");
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (url.includes("api.ted.europa.eu")) return Response.json({ totalNoticeCount: 0, notices: [] }, { status: ted });
        if (url.includes("cerpp.eprocurement.gov.gr")) return Response.json({ totalElements: 0, content: [] }, { status: gr });
        throw new Error(`Unexpected request to ${url}`);
      }));
      expect([ted, gr, await sendDailyAlerts({ DB: db, ...settings }, new Date("2026-12-31T06:17:00Z"))]).toEqual([ted, gr, { sent: 0, failed, more: false }]);
    }
  });

  it("never sends a notice twice when the request ends while an email is on its way", async () => {
    let published = [invented({ noticeId: "9-2026", title: "Invented works, first" })];
    const { raw, at, wholeDay } = service(() => published);
    for (const n of [1, 2, 3, 4]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    const all: Email[] = [];
    // The second email is taken in, and then nothing more is ever heard of this request.
    await new Promise<void>((ended) => {
      const sent = mailbox((email) => { all.push(email); if (sent.length < 2) return delivered(); ended(); return new Promise<Response>(() => undefined); });
      void at("2026-12-31T06:17:00Z");
    });
    expect(readers(all)).toEqual(["r1", "r2"]);
    mailbox((email) => { all.push(email); return delivered(); });
    expect(await wholeDay("2026-12-31T06:18:00Z")).toEqual({ sent: 3, failed: 1, more: false }); // nobody knows about r2: it shows as failed
    expect(readers(all)).toEqual(["r1", "r2", "r3", "r4"]);
    published = [...published, invented({ noticeId: "10-2026", title: "Invented works, second" })];
    await wholeDay("2027-01-01T06:17:00Z");
    expect(readers(all)).toEqual(["r1", "r2", "r3", "r4", "r1", "r2", "r3", "r4"]);
    for (const reader of ["r1", "r2", "r3", "r4"]) {
      const text = all.filter((m) => m.to[0] === `${reader}@example.org`).map((m) => m.text).join();
      expect([reader, text.split("/tenders/ted/9-2026").length - 1, text.split("/tenders/ted/10-2026").length - 1]).toEqual([reader, 1, 1]);
    }
  });

  it("sends no email that it could not note first", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let broken = true;
    const { raw, at, deliveries } = service(undefined, (db) => ({ ...db, prepare: (sql) => { if (broken && /INSERT[^]*alert_deliveries/.test(sql)) { broken = false; throw new Error("D1 is down"); } return db.prepare(sql); } }));
    for (const n of [1, 2]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    const sent = mailbox();
    expect(await at("2026-12-31T06:17:00Z")).toEqual({ sent: 1, failed: 1, more: false });
    expect([readers(sent), deliveries()]).toEqual([["r2"], ["r2 ted:9-2026"]]);
    expect(await at("2027-01-01T06:17:00Z")).toEqual({ sent: 1, failed: 0, more: false });
    expect(readers(sent)).toEqual(["r2", "r1"]);
  });

  it("counts an alert whose stored search cannot be read as failed, and goes on with the others", async () => {
    const problems = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { raw, wholeDay, deliveries } = service();
    subscribe(raw, "r1", '{"q":"road', 1, nth(1));
    subscribe(raw, "r2", { q: "word2" }, 1, nth(2));
    subscribe(raw, "r3", "null", 1, nth(3));
    subscribe(raw, "r4", { q: "word4" }, 1, nth(4));
    const sent = mailbox();
    expect(await wholeDay("2026-12-31T06:17:00Z")).toEqual({ sent: 2, failed: 2, more: false });
    expect(readers(sent)).toEqual(["r2", "r4"]);
    expect(deliveries()).toEqual(["r2 ted:9-2026", "r4 ted:9-2026"]);
    expect(problems).toHaveBeenCalledTimes(2);
  });

  it("stops at 80 emails a day, in the middle of a request or between two, and closes the day", async () => {
    for (const [already, parts] of [
      [EMAILS_PER_DAY - 1, [{ sent: 80, failed: 0, more: false, held: true }]],
      [EMAILS_PER_DAY - ALERTS_PER_PART, [{ sent: 80, failed: 0, more: true }, { sent: 80, failed: 0, more: false, held: true }]],
    ] as const) {
      const { raw, at, wholeDay, deliveries, startAt } = service();
      for (const n of [1, 2, 3, 4, 5]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
      startAt({ ...newDay, sent: already });
      const sent = mailbox();
      for (const report of parts) expect(await at("2026-12-31T06:17:00Z")).toEqual(report);
      expect(await at("2026-12-31T12:17:00Z")).toBeNull();
      expect(sent).toHaveLength(80 - already);
      expect(deliveries()).toHaveLength(80 - already); // an alert that was held back keeps its notices
      await wholeDay("2027-01-01T06:17:00Z");
      expect(readers(sent)).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    }
  });

  it("does not hold the day back when the 80th email was for the last alert", async () => {
    const { raw, at, startAt } = service();
    subscribe(raw, "r1", { q: "word" }, 1, nth(1));
    startAt({ ...newDay, sent: 79 });
    mailbox();
    expect(await at("2026-12-31T06:17:00Z")).toEqual({ sent: 80, failed: 0, more: false });
  });

  it("never writes to someone who has not confirmed, wherever they stand in the list", async () => {
    const { raw, at, deliveries } = service();
    for (const n of [1, 2, 3, 4, 5, 6]) subscribe(raw, `r${n}`, { q: `word${n}` }, n === 2 || n === 5 ? 1 : 0, nth(n));
    const sent = mailbox();
    expect(await at("2026-12-31T06:17:00Z")).toEqual({ sent: 2, failed: 0, more: false });
    expect(readers(sent)).toEqual(["r2", "r5"]);
    expect(deliveries()).toEqual(["r2 ted:9-2026", "r5 ted:9-2026"]);
  });

  it("gives every email the unsubscribe headers and links of its own reader", async () => {
    const { raw, at } = service();
    for (const n of [1, 2]) subscribe(raw, `r${n}`, { q: "same words" }, 1, nth(n));
    const sent = mailbox();
    await at("2026-12-31T06:17:00Z");
    expect(sent).toHaveLength(2);
    for (const [i, email] of sent.entries()) {
      const url = `https://tenderatlas.shop/alerts/unsubscribe?token=token-of-r${i + 1}`;
      expect(email.headers).toEqual({ "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
      for (const body of [email.text, email.html]) expect(body.match(/https:\/\/[^\s"<]*unsubscribe[^\s"<]*/g)).toEqual([url]);
    }
  });

  it("is silent for the rest of a finished day, and begins with the first alert again the day after", async () => {
    let published = [invented({ noticeId: "9-2026" })];
    const { raw, at, wholeDay } = service(() => published);
    for (const n of [1, 2, 3, 4]) subscribe(raw, `r${n}`, { q: `word${n}` }, 1, nth(n));
    const sent = mailbox();
    await wholeDay("2026-12-31T06:17:00Z");
    expect(readers(sent)).toEqual(["r1", "r2", "r3", "r4"]);
    published = [invented({ noticeId: "10-2026", title: "Invented works, second" })];
    expect([await at("2026-12-31T06:19:00Z"), await at("2026-12-31T23:59:00Z"), await at("2027-01-01T00:17:00Z")]).toEqual([null, null, null]);
    expect(sent).toHaveLength(4);
    expect(await at("2027-01-01T06:17:00Z")).toEqual({ sent: ALERTS_PER_PART, failed: 0, more: true });
    expect(readers(sent.slice(4))).toEqual(["r1", "r2", "r3", "r4"].slice(0, ALERTS_PER_PART));
  });

  describe("calls to anything outside in one request, of which Cloudflare allows 50", () => {
    /** The same database, with a note of each query that runs and each batch. `fails` breaks the calls it picks. */
    function counted(db: D1Database, calls: string[], fails: (sql: string) => boolean): D1Database {
      const inner = new WeakMap<D1Statement, D1Statement>();
      const call = (sql: string) => { calls.push(`D1 ${sql}`); if (fails(sql)) throw new Error("D1 is down"); };
      const wrap = (sql: string, statement: D1Statement): D1Statement => {
        const own: D1Statement = {
          bind: (...values) => wrap(sql, statement.bind(...values)),
          first: async <T,>() => { call(sql); return statement.first<T>(); },
          all: async <T,>() => { call(sql); return statement.all<T>(); },
          run: async () => { call(sql); return statement.run(); },
        };
        inner.set(own, statement);
        return own;
      };
      return { prepare: (sql) => wrap(sql, db.prepare(sql)), batch: async (all) => { call("batch"); return db.batch(all.map((s) => inner.get(s)!)); } };
    }
    let measured = 0;
    /**
     * One full request with one more alert waiting, through the real search of the archive, TED and KIMDIS.
     * Each on a day of its own: the exchange rates are remembered for 12 hours, and would be missing from the count.
     */
    async function measure(queries: object[], bad: { drops?: boolean; noEmail?: boolean; noLists?: boolean } = {}) {
      const ingested = Date.parse("2026-12-31T06:02:00Z") + measured++ * 86400000;
      vi.useFakeTimers({ toFake: ["Date"], now: ingested });
      const { db, raw } = archive();
      await upsertNotices(db, [invented({ noticeId: "1-2026", title: "Invented road works" })]);
      vi.setSystemTime(ingested + 15 * 60_000); // no lists were made after this ingest, so the first alert makes them
      queries.slice(0, ALERTS_PER_PART + 1).forEach((query, i) => subscribe(raw, `r${i + 1}`, query, 1, nth(i + 1)));
      const calls: string[] = [];
      const asked = (host: string) => calls.filter((c) => c === host).length;
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        const host = new URL(url).hostname;
        calls.push(host);
        if (host === "www.ecb.europa.eu") { // not asked again
          if (bad.drops) throw new TypeError("fetch failed");
          return new Response("<Cube time='2026-12-31'><Cube currency='USD' rate='1.1'/></Cube>");
        }
        if (bad.drops && asked(host) % 2 === 1) throw new TypeError("fetch failed");
        if (host === "api.resend.com") return bad.noEmail ? new Response("{}", { status: 429 }) : delivered();
        if (host === "api.ted.europa.eu") return Response.json({ totalNoticeCount: 1, notices: [{ "publication-number": "9-2026", "publication-date": day(0), "notice-title": "Invented road repair", "buyer-country": ["GRC"], "classification-cpv": ["45000000"], "estimated-value-proc": 1000, "estimated-value-cur-proc": "EUR" }] });
        if (host === "cerpp.eprocurement.gov.gr") return Response.json({ totalElements: 1, content: [{ referenceNumber: "26PROC1", title: "Invented road signs", submissionDate: day(0), totalCostWithoutVAT: 1000, objectDetails: [{ cpvs: ["45000000"] }] }] });
        throw new Error(`Unexpected request to ${url}`);
      }));
      let batches = 0;
      const env = { DB: counted(db, calls, (sql) => sql === "batch" && batches++ === 0 && Boolean(bad.noLists)), ...settings };
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const report = await sendDailyAlerts(env);
      return { report, total: calls.length, ted: asked("api.ted.europa.eu"), gr: asked("cerpp.eprocurement.gov.gr"), rates: asked("www.ecb.europa.eu"), emails: asked("api.resend.com") };
    }
    const words = [{ q: "road" }, { q: "road", country: "GRC" }, { q: "road", cpv: "45000000" }, { q: "road works" }];
    const lists = [{ country: "GRC" }, { cpv: "45000000" }, {}, { country: "GRC", cpv: "45000000" }];

    const n = ALERTS_PER_PART;

    it("stays under it on an ordinary day", async () => {
      for (const queries of [words, lists]) {
        const found = await measure(queries);
        expect(found).toMatchObject({ report: { sent: n, failed: 0, more: true }, ted: n, gr: n, rates: 1, emails: n });
        expect(found.total).toBeLessThanOrEqual(50);
      }
    });

    it("stays under it when TED, KIMDIS, the ECB and Resend each drop the first connection of every alert", async () => {
      for (const queries of [words, lists]) {
        const found = await measure(queries, { drops: true });
        expect(found).toMatchObject({ report: { sent: n, failed: 0, more: true }, ted: 2 * n, gr: 2 * n, rates: n, emails: 2 * n });
        expect(found.total).toBeLessThanOrEqual(50);
      }
    });

    it("needs no more than the sum named at ALERTS_PER_PART when, besides, every email is refused and the kept lists cannot be made", async () => {
      for (const noLists of [false, true]) {
        const found = await measure(lists, { drops: true, noEmail: true, noLists });
        expect(found).toMatchObject({ report: { sent: 0, failed: n, more: true }, ted: 2 * n, gr: 2 * n, rates: n, emails: 2 * n });
        expect(found.total).toBeLessThanOrEqual(n * 15 + 5 + 3);
        expect(found.total).toBeLessThanOrEqual(50);
      }
    });
  });
  describe("the endpoint", () => {
    const { POST } = (ingestRoute.options as unknown as { server: { handlers: { POST(context: { request: Request }): Promise<Response> } } }).server.handlers;
    const post = (query = "", secret = "test-secret") => POST({ request: new Request(`https://atlas.example/api/public/ingest${query}`, { method: "POST", headers: { authorization: `Bearer ${secret}` } }) });
    /** Every publisher is down, so nothing but an email could go out. */
    function site() {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T06:17:00Z") });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { db, raw } = archive();
      setCfEnv({ DB: db });
      vi.stubEnv("CRON_SECRET", "test-secret");
      vi.stubEnv("RESEND_API_KEY", settings.RESEND_API_KEY);
      vi.stubEnv("NOTIFICATION_FROM_EMAIL", settings.NOTIFICATION_FROM_EMAIL);
      const asked: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return url === RESEND ? delivered() : new Response("", { status: 503 }); }));
      const kept = () => (raw.prepare("SELECT key FROM site_cache WHERE key LIKE 'alerts:%' ORDER BY key").all() as { key: string }[]).map((row) => row.key);
      return { db, raw, asked, kept };
    }

    it("sends emails only when asked for them, and only to whoever knows the secret", async () => {
      const { db, raw, asked, kept } = site();
      subscribe(raw, "r1", { q: "invented" }, 1, nth(1));
      await upsertNotices(db, [invented({ noticeId: "9-2026" })]);
      expect((await post("?only=alerts", "wrong")).status).toBe(401);
      expect(asked).toEqual([]);
      expect((await post()).status).toBe(200); // the ingest
      expect([asked.length > 0, asked.includes(RESEND), kept()]).toEqual([true, false, []]);
      const answer = await post("?only=alerts");
      expect([answer.status, answer.headers.get("cache-control"), await answer.json()]).toEqual([200, "no-store", { alerts: { sent: 1, failed: 0, more: false } }]);
      expect(asked.filter((url) => url === RESEND)).toHaveLength(1);
      expect(kept()).toEqual(["alerts:last-day", "alerts:progress"]);
      expect(await (await post("?only=alerts")).json()).toEqual({ alerts: null });
      expect(asked.filter((url) => url === RESEND)).toHaveLength(1);
    });

    it("sends nothing while the switch is off", async () => {
      const { db, raw, asked, kept } = site();
      subscribe(raw, "r1", { q: "invented" }, 1, nth(1));
      await upsertNotices(db, [invented({ noticeId: "9-2026" })]);
      daily.on = false;
      try {
        expect(await (await post("?only=alerts")).json()).toEqual({ alerts: null });
        expect((await post()).status).toBe(200);
      } finally { daily.on = true; }
      expect([asked.includes(RESEND), kept()]).toEqual([false, []]);
    });

    it("answers 503 and leaves the day open when the email service is not set up", async () => {
      const { raw, kept } = site();
      subscribe(raw, "r1", { q: "invented" }, 1, nth(1));
      vi.stubEnv("RESEND_API_KEY", "");
      expect((await post("?only=alerts")).status).toBe(503);
      expect(kept()).toEqual([]);
    });
  });
});
