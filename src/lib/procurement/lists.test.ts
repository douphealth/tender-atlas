// @vitest-environment node
// The stored listing pages must give the answers the listing queries gave. The queries as they were before the lists
// existed are written out here (`asked`, `hubsBefore`, `coverageBefore`), so both sides are checked against them.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COUNTRIES, CPV_DIVISIONS, SOURCE_KEYS, type SourceKey } from "./catalog";
import { LISTING_SOURCES, listDocs, readWindow } from "./lists";
import { cpvPrefix, normalize, parseSearch, type Notice, type SearchParams } from "./sources";
import { archiveTotals, listStoredBuyers, rebuildLists, sitemapHubs, sitemapListingCoverage, storedSearch, upsertNotices, type D1Database, type D1Statement } from "./store";

class SqlStatement implements D1Statement {
  private values: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string, private log: string[]) {}
  bind(...values: unknown[]): D1Statement { this.values = values; return this; }
  async first<T>(): Promise<T | null> { this.log.push(this.sql); return (this.db.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
  async all<T>(): Promise<{ results: T[] }> { this.log.push(this.sql); return { results: this.db.prepare(this.sql).all(...this.values as never[]) as T[] }; }
  async run(): Promise<unknown> { this.log.push(this.sql); return this.db.prepare(this.sql).run(...this.values as never[]); }
}

const migrations = new URL("../../../migrations/", import.meta.url);
interface Lab { raw: DatabaseSync; db: D1Database; log: string[]; refuse: (sql: RegExp | null) => void }
/** An in-memory archive with the migrations up to `upTo`, a log of its SQL, and a switch that makes some of it fail. */
function lab(upTo = "9999"): Lab {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= upTo).sort()) raw.exec(readFileSync(new URL(file, migrations), "utf8"));
  const log: string[] = [];
  let refused: RegExp | null = null;
  const db: D1Database = {
    prepare: (sql) => { if (refused?.test(sql)) throw new Error("D1_ERROR: exceeded its daily limit (7500)"); return new SqlStatement(raw, sql, log); },
    batch: async (statements) => {
      raw.exec("BEGIN");
      try { for (const statement of statements) await statement.run(); raw.exec("COMMIT"); }
      catch (error) { raw.exec("ROLLBACK"); throw error; }
      return [];
    },
  };
  return { raw, db, log, refuse: (sql) => { refused = sql; } };
}

const NOW = Date.parse("2026-11-20T18:40:00Z");
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Invented notices over 40 days: every publisher and country, busy and empty sectors, equal dates, odd records. */
function archive(count = 1600): Notice[] {
  let state = 11;
  const pick = <T,>(list: readonly T[]): T => { state = (state * 1103515245 + 12345) % 2147483648; return list[Math.floor((state / 2147483648) * list.length)]!; };
  const ted = COUNTRIES.filter((c) => c.iso3 !== "USA").map((c) => c.iso3);
  return Array.from({ length: count }, (_, i) => {
    const source = pick<SourceKey>(["ted", "ted", "ted", "gr", "gr", "fr", "uk", "wb"]);
    const country = source === "ted" ? pick([...ted, "DEU", "DEU", "POL", "POL", "GBR", "TUR", ""]) : { gr: "GRC", fr: "FRA", uk: "GBR", wb: "", sam: "USA" }[source];
    const sectors = CPV_DIVISIONS.map((d) => d.code.slice(0, 2)).filter((d) => d !== "76");
    const cpv = source === "wb" ? [] : Array.from({ length: pick([0, 1, 1, 2, 3]) }, () => `${pick([...sectors, "45", "45", "45", "33", "33", "30"])}${pick(["000000", "230000", "100000"])}`);
    const age = pick([0, 1, 2, 3, 5, 6, 7, 8, 12, 13, 14, 20, 28, 29, 30, 31, 35, 39, -1]);
    const notice = normalize({
      source, noticeId: `${pick(["", "A", "B"])}${10_000 + i}-2026`, title: i % 97 === 0 ? "" : `Invented works ${i}`, buyer: i % 41 === 0 ? null : `Invented authority ${pick([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => n * pick([1, 7, 31])))}`,
      country, publishedAt: new Date(NOW - age * DAY).toISOString(), updatedAt: i % 3 ? null : new Date(NOW - pick([0, 4, 33]) * DAY).toISOString(),
      deadline: i % 5 ? new Date(NOW + pick([3, 9, 40]) * DAY).toISOString() : null, value: i % 4 ? 1000 * i : null, currency: "EUR", cpv, url: `https://example.org/${i}`,
    });
    return { ...notice, valueEur: notice.value };
  });
}

/** The two listing queries as they were before the lists: how many match, and the ids of one page. */
function asked(raw: DatabaseSync, p: SearchParams, sources: readonly SourceKey[]): { total: number; ids: string[] } {
  const where = ["n.published_at >= ?", sources.length ? `n.source IN (${sources.map(() => "?").join(",")})` : "0"];
  const values: unknown[] = [new Date(Date.now() - p.days * DAY).toISOString().slice(0, 10), ...sources];
  if (p.country) { where.push("n.country = ?"); values.push(p.country); }
  if (p.cpv) { const cpv = cpvPrefix(p.cpv); where.push("EXISTS (SELECT 1 FROM json_each(n.cpv) WHERE substr(json_each.value, 1, ?) = ?)"); values.push(cpv.length, cpv); }
  const total = (raw.prepare(`SELECT COUNT(*) AS total FROM notices n WHERE ${where.join(" AND ")}`).get(...values as never[]) as { total: number }).total;
  const rows = raw.prepare(`SELECT n.id FROM notices n WHERE ${where.join(" AND ")} ORDER BY n.published_at DESC, n.id DESC LIMIT 50 OFFSET ?`).all(...values as never[], (p.page - 1) * 50) as { id: string }[];
  return { total, ids: rows.map((r) => r.id) };
}

/** Every listing page of the site, as its route asks for it. */
function pages(): { p: SearchParams; only?: SourceKey[] }[] {
  const listing = (c: { sources: SourceKey[] }) => c.sources.filter((s) => LISTING_SOURCES.includes(s));
  return [
    { p: parseSearch({ days: 7 }), only: ["ted", "fr", "wb"] },
    ...Array.from({ length: 40 }, (_, i) => ({ p: parseSearch({ page: i + 1 }) })),
    ...COUNTRIES.map((c) => ({ p: parseSearch({ country: c.iso3, days: 30 }), only: c.sources })),
    ...CPV_DIVISIONS.map((d) => ({ p: parseSearch({ cpv: d.code, days: 30 }), only: [...LISTING_SOURCES] })),
    ...COUNTRIES.flatMap((c) => CPV_DIVISIONS.map((d) => ({ p: parseSearch({ country: c.iso3, cpv: d.code, days: 30 }), only: listing(c) }))),
  ];
}
const strip = <T extends { fetchedAt: string; durationMs: number }>(result: T | null) => { if (!result) return null; const { fetchedAt: _a, durationMs: _b, ...rest } = result; return rest; };
/** Statements that walk the archive. Allowed on a page view: the freshness stamp, the stored copy, and notices by id. */
const walks = (log: string[]) => log.filter((sql) => /FROM notices/.test(sql) && !/^SELECT MAX\(last_seen_at\)|FROM site_cache WHERE key|WHERE id IN/.test(sql));
const ingested = (l: Lab, at: number) => l.raw.prepare("UPDATE notices SET last_seen_at = ?").run(new Date(at).toISOString());

async function both(notices = archive()): Promise<{ plain: Lab; kept: Lab }> {
  const plain = lab(), kept = lab();
  for (const l of [plain, kept]) { await upsertNotices(l.db, notices); ingested(l, NOW); }
  await rebuildLists(kept.db);
  return { plain, kept };
}

describe("stored listing pages", () => {
  it("gives every listing page the notices, order, totals and health that the queries give", async () => {
    const { plain, kept } = await both();
    kept.log.length = 0;
    let full = 0, thin = 0, empty = 0;
    for (const { p, only } of pages()) {
      const before = asked(plain.raw, p, only ?? SOURCE_KEYS);
      const stored = await storedSearch(p, kept.db, only);
      expect(stored?.total, JSON.stringify(p)).toBe(before.total);
      expect(stored?.items.map((n) => n.id)).toEqual(before.ids); // no matched records in this data, so nothing is reordered
      expect(strip(stored)).toEqual(strip(await storedSearch(p, plain.db, only)));
      if (before.ids.length === 50) full++; else if (before.ids.length === 0) empty++; else thin++;
    }
    expect(Math.min(full, thin, empty)).toBeGreaterThan(5); // the data covers all three cases
    // Without a source there is nothing to list; those pages (US x CPV) still ask, and the query reads no rows.
    expect(walks(kept.log).filter((sql) => !/ AND 0/.test(sql))).toEqual([]);
  }, 60_000);

  it("reads one stored row and the listed notices, not the window", async () => {
    const { kept } = await both();
    kept.log.length = 0;
    await storedSearch(parseSearch({ cpv: "45000000" }), kept.db, [...LISTING_SOURCES]);
    expect(kept.log).toHaveLength(3); // freshness, the list, its notices
    expect(walks(kept.log)).toEqual([]);
    const plan = (sql: string) => (kept.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
    expect(plan(kept.log[1]!)).not.toMatch(/SCAN (?!CONSTANT)/);
    expect(plan(kept.log[2]!)).toContain("SEARCH notices USING INDEX sqlite_autoindex_notices_1 (id=?)");
  });

  it("stays exact when midnight moves the 30-day window before the next ingest", async () => {
    const { plain, kept } = await both();
    const total = (await storedSearch(parseSearch({}), kept.db))!.total;
    vi.setSystemTime(NOW + 12 * HOUR); // the next morning, UTC
    kept.log.length = 0;
    for (const { p, only } of pages().filter((_, i) => i < 130 || i % 9 === 0)) expect(strip(await storedSearch(p, kept.db, only))).toEqual(strip(await storedSearch(p, plain.db, only)));
    expect((await storedSearch(parseSearch({}), kept.db))!.total).toBeLessThan(total!);
    expect(walks(kept.log).filter((sql) => !/ AND 0/.test(sql))).toEqual([]);
  }, 60_000);

  it("leaves filters, keywords, longer windows and full CPV codes to the queries, with the same answers", async () => {
    const { plain, kept } = await both();
    for (const input of [{ q: "works" }, { deadline: "7d" }, { minValueEur: "5000" }, { days: 60 }, { days: 90, country: "DEU" }, { source: "gr" }, { country: "TUR" }, { cpv: "45230000" }, { cpv: "30230000", country: "GRC" }]) {
      const p = parseSearch(input);
      const answer = await storedSearch(p, kept.db);
      expect(answer!.total, JSON.stringify(input)).toBeGreaterThan(0);
      expect(strip(answer)).toEqual(strip(await storedSearch(p, plain.db)));
      if (!p.q && p.deadline === "any" && p.minValueEur == null) expect(answer!.total).toBe(asked(plain.raw, p, SOURCE_KEYS.filter((s) => p.source === "all" || p.source === s)).total);
    }
  });

  it("answers from the queries when a listed notice is gone or the lists cannot be read", async () => {
    const { plain, kept } = await both();
    const p = parseSearch({ cpv: "45000000" });
    const first = asked(kept.raw, p, SOURCE_KEYS).ids[0]!;
    for (const l of [plain, kept]) l.raw.prepare("DELETE FROM notices WHERE id = ?").run(first);
    const answer = await storedSearch(p, kept.db);
    expect(strip(answer)).toEqual(strip(await storedSearch(p, plain.db)));
    expect(answer!.items.some((n) => n.id === first)).toBe(false);
    kept.refuse(/site_cache/);
    expect(strip(await storedSearch(p, kept.db))).toEqual(strip(await storedSearch(p, plain.db)));
    kept.refuse(/./);
    expect(await storedSearch(p, kept.db)).toBeNull(); // the database is down: the caller goes on to the live publishers
  });

  it("works without the site_cache table (migration 0004 not applied)", async () => {
    const old = lab("0003");
    await upsertNotices(old.db, archive(300));
    ingested(old, NOW - 2 * HOUR);
    const p = parseSearch({ country: "DEU" });
    expect((await storedSearch(p, old.db))!.total).toBe(asked(old.raw, p, SOURCE_KEYS).total);
    expect(await listStoredBuyers(old.db)).not.toHaveLength(0);
  });

  it("keeps the previous lists while an ingest runs, and drops them when no rebuild follows", async () => {
    const { kept } = await both();
    const p = parseSearch({ country: "DEU" });
    vi.setSystemTime(NOW + 6 * HOUR);
    const before = (await storedSearch(p, kept.db))!.total!;
    const fresh = { ...archive(1)[0]!, id: "ted:NEW-2026", noticeId: "NEW-2026", source: "ted" as const, country: "DEU", publishedAt: "2026-11-21" };
    await upsertNotices(kept.db, [fresh]); // the ingest has started; its lists come at the end
    kept.log.length = 0;
    expect((await storedSearch(p, kept.db))!.total).toBe(before);
    expect(walks(kept.log)).toEqual([]);
    vi.setSystemTime(NOW + 6 * HOUR + 6 * MINUTE); // no rebuild: this view makes the lists again
    const after = await storedSearch(p, kept.db);
    expect(after!.items[0]!.id).toBe("ted:NEW-2026");
    expect(after!.total).toBe(asked(kept.raw, p, SOURCE_KEYS).total);
    kept.log.length = 0;
    await storedSearch(p, kept.db);
    expect(walks(kept.log)).toEqual([]);
  });

  it("does not use lists that missed a whole ingest", async () => {
    const { kept } = await both();
    vi.setSystemTime(NOW + 12 * HOUR);
    await upsertNotices(kept.db, [{ ...archive(1)[0]!, id: "ted:NEW-2026", noticeId: "NEW-2026", source: "ted", country: "DEU", publishedAt: "2026-11-21" }]);
    expect((await storedSearch(parseSearch({ country: "DEU" }), kept.db))!.items[0]!.id).toBe("ted:NEW-2026");
  });

  it("makes missing lists once when many pages ask at the same time, as after a deploy", async () => {
    const plain = lab(), kept = lab();
    for (const l of [plain, kept]) { await upsertNotices(l.db, archive()); ingested(l, NOW - 2 * HOUR); }
    const rebuilds = () => kept.log.filter((sql) => /SELECT source, notice_id, country/.test(sql)).length;
    const asks = pages().filter((_, i) => i % 40 === 0);
    const answers = await Promise.all(asks.map(({ p, only }) => storedSearch(p, kept.db, only)));
    expect(rebuilds()).toBe(1);
    for (const [i, { p, only }] of asks.entries()) expect(answers[i]!.total).toBe(asked(plain.raw, p, only ?? SOURCE_KEYS).total);
    kept.log.length = 0;
    await storedSearch(parseSearch({ cpv: "33000000" }), kept.db, [...LISTING_SOURCES]);
    expect(walks(kept.log)).toEqual([]);
  });

  it("tries a failing rebuild once an hour, and answers from the queries meanwhile", async () => {
    const l = lab();
    await upsertNotices(l.db, archive(400));
    ingested(l, NOW - 2 * HOUR);
    l.refuse(/^INSERT INTO site_cache.*DO UPDATE SET value/s); // the lists cannot be stored
    const p = parseSearch({ country: "GRC" }), expected = asked(l.raw, p, SOURCE_KEYS).total;
    const tries = () => l.log.filter((sql) => /SELECT source, notice_id, country/.test(sql)).length;
    for (let i = 0; i < 5; i++) { vi.setSystemTime(NOW + i * 10 * MINUTE); expect((await storedSearch(p, l.db))!.total).toBe(expected); }
    expect(tries()).toBe(1);
    vi.setSystemTime(NOW + 61 * MINUTE);
    l.refuse(null);
    expect((await storedSearch(p, l.db))!.total).toBe(expected);
    expect(tries()).toBe(2);
  });

  it("keeps the ranked buyers, equal to the grouped query", async () => {
    const { plain, kept } = await both();
    const ranked = await listStoredBuyers(plain.db);
    kept.log.length = 0;
    expect(await listStoredBuyers(kept.db)).toEqual(ranked);
    expect(await listStoredBuyers(kept.db, 5)).toEqual(ranked!.slice(0, 5));
    expect(walks(kept.log)).toEqual([]);
  });

  it("gives the home page the totals that its links to the search show, or none", async () => {
    const { kept } = await both();
    // SQLite's date('now') does not follow this test's clock, so the due count is asked with that clock's dates.
    const due = () => (kept.raw.prepare("SELECT COUNT(*) AS n FROM notices WHERE published_at >= ? AND deadline_at >= ? AND deadline_at <= ?")
      .get(...[-30, 0, 7].map((d) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10))) as { n: number }).n;
    for (const later of [0, 4 * HOUR, 6 * HOUR, 12 * HOUR]) { // over midnight, before the next ingest
      vi.setSystemTime(NOW + later);
      kept.log.length = 0;
      const totals = await archiveTotals(kept.db);
      expect(walks(kept.log)).toEqual([]);
      expect(totals).toMatchObject({ week: (await storedSearch(parseSearch({ days: 7 }), kept.db))!.total, due: due() });
      const held = kept.raw.prepare("SELECT source, COUNT(*) AS count, MAX(CASE WHEN published_at <= ? THEN published_at END) AS newest FROM notices WHERE published_at >= ? GROUP BY source")
        .all(new Date(NOW).toISOString().slice(0, 10), new Date(NOW - 30 * DAY).toISOString().slice(0, 10)) as { source: string; count: number; newest: string }[];
      expect(totals!.sources).toEqual(Object.fromEntries(held.map((r) => [r.source, { count: r.count, newest: r.newest }])));
      expect(Math.min(totals!.week, totals!.due)).toBeGreaterThan(50);
    }
    kept.refuse(/site_cache/);
    expect(await archiveTotals(kept.db)).toBeNull();
    expect(await archiveTotals(undefined)).toBeNull();
  });

  it("stores rows that fit D1 (2 MB) for an archive several times today's size", async () => {
    const day = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
    const rows = Array.from({ length: 40_000 }, (_, i) => ({ source: "gr" as const, notice_id: `26PROC0${10_000_000 + i}`, country: "GRC", published_at: day(i % 31), updated_at: null, cpv: '["45000000","33000000","71000000"]' }));
    const docs = listDocs({ seen: new Date(NOW).toISOString(), from: day(30), rows });
    expect(Math.max(...docs.map(([, value]) => value.length))).toBeLessThan(1_000_000);
    expect(docs.length).toBeLessThan(100);
  });
});

// The sitemap's listing-page queries before the lists: the same rules, computed by SQL in three walks.
const LISTED = "('ted','fr','gr','uk')";
const own = (iso3: string) => COUNTRIES.find((c) => c.iso3 === iso3)?.sources ?? [];
function hubsBefore(raw: DatabaseSync) {
  const rows = raw.prepare(`SELECT n.country AS country, n.source AS source, substr(j.value, 1, 2) || '000000' AS division,
    COUNT(DISTINCT n.id) AS c, MAX(COALESCE(n.updated_at, n.published_at)) AS lastmod FROM notices n, json_each(n.cpv) j
    WHERE n.country IS NOT NULL AND n.source IN ${LISTED} AND n.published_at >= ? GROUP BY n.country, division, n.source`)
    .all(new Date(Date.now() - 29 * DAY).toISOString().slice(0, 10)) as { country: string; source: SourceKey; division: string; c: number; lastmod: string }[];
  const hubs = new Map<string, { country: string; division: string; lastmod: string; count: number }>();
  for (const r of rows.filter((x) => own(x.country).includes(x.source) && LISTING_SOURCES.includes(x.source))) {
    const hub = hubs.get(r.country + r.division) ?? { country: r.country, division: r.division, lastmod: "", count: 0 };
    hub.count += r.c;
    if (r.lastmod > hub.lastmod) hub.lastmod = r.lastmod;
    hubs.set(r.country + r.division, hub);
  }
  return [...hubs.values()].filter((h) => h.count >= 5).map(({ count: _, ...hub }) => hub).sort((a, b) => (a.country + a.division < b.country + b.division ? -1 : 1));
}
function coverageBefore(raw: DatabaseSync) {
  const since = new Date(Date.now() - 29 * DAY).toISOString().slice(0, 10);
  const countries = raw.prepare("SELECT country AS k, source AS s, COUNT(*) AS c FROM notices WHERE country IS NOT NULL AND published_at >= ? GROUP BY country, source").all(since) as { k: string; s: SourceKey; c: number }[];
  const divisions = raw.prepare(`SELECT substr(j.value, 1, 2) || '000000' AS k FROM notices n, json_each(n.cpv) j WHERE n.source IN ${LISTED} AND n.published_at >= ?
    GROUP BY k HAVING COUNT(DISTINCT n.source || ':' || n.notice_id) >= 5`).all(since) as { k: string }[];
  const per = new Map<string, number>();
  for (const r of countries) if (own(r.k).includes(r.s)) per.set(r.k, (per.get(r.k) ?? 0) + r.c);
  return { countries: new Set([...per].filter(([, c]) => c >= 5).map(([k]) => k)), divisions: new Set(divisions.map((r) => r.k)) };
}

describe("sitemap listing pages", () => {
  it("lists the same country, CPV and country x CPV pages, with the same dates, as the former queries", async () => {
    const { plain } = await both();
    const window = await readWindow(plain.db);
    const hubs = sitemapHubs(window);
    expect(hubs.length).toBeGreaterThan(20);
    expect(hubs).toEqual(hubsBefore(plain.raw));
    const before = coverageBefore(plain.raw);
    expect(sitemapListingCoverage(window)).toEqual(before);
    expect(before.countries.size).toBeGreaterThan(10);
    expect(before.divisions.size).toBeLessThan(CPV_DIVISIONS.length); // a division without notices stays unlisted
  });
});
