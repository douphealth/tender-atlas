import { COUNTRIES, SOURCE_KEYS, SOURCES, type SourceKey } from "./catalog";
import { collect, cpvPrefix, SAM_OFF, type Env, type Notice, type SearchParams, type SearchResult } from "./sources";
import { officialEuroRates, toEur } from "./money";
import { buyerSlug, reconcileNotices } from "./reconcile";
import { sharedCached, STORED_TTL } from "./cache";
import { divisions, LISTING_SOURCES, readWindow, storedBuyers, storedList, storedTotals, storeLists, type ArchiveTotals, type ArchiveWindow } from "./lists";

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface D1Database { prepare(sql: string): D1Statement; batch(statements: D1Statement[]): Promise<unknown[]> }
export interface AtlasEnv extends Env {
  DB?: D1Database | undefined;
  TURNSTILE_SECRET_KEY?: string | undefined;
  RESEND_API_KEY?: string | undefined;
  NOTIFICATION_FROM_EMAIL?: string | undefined;
  NOTIFICATION_TO_EMAIL?: string | undefined;
  STRIPE_SECRET_KEY?: string | undefined;
  STRIPE_PRICE_ID?: string | undefined;
  STRIPE_WEBHOOK_SECRET?: string | undefined;
  CRON_SECRET?: string | undefined;
}

const dateAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const pageSize = 50;
/** Marks, in a result, the publishers whose notices come from the stored archive. */
export const ARCHIVE = "TenderAtlas archive";
const json = (value: unknown) => JSON.stringify(value);
interface StoredRow { payload: string; value_eur: number | null }
/** A stored notice. Its status is from the last ingest that brought it, so a deadline that is over since then is applied here. */
function rowNotice(row: { payload: string; value_eur?: number | null }): Notice {
  const n: Notice = { ...JSON.parse(row.payload), valueEur: row.value_eur ?? null };
  if (n.status === "open" && n.deadlineAt && n.deadlineAt < dateAgo(0)) n.status = "deadline-passed";
  return n;
}

// When each database was last found fresh, per isolate: the check runs before every stored search.
const freshCheckedAt = new WeakMap<D1Database, number>();
async function usableDb(db?: D1Database): Promise<D1Database | null> {
  if (!db) return null;
  if (Date.now() - (freshCheckedAt.get(db) ?? 0) < 60_000) return db;
  try {
    // MAX over notices_last_seen_idx reads one row; an empty table gives null. (COUNT(*) read every row.)
    const row = await db.prepare("SELECT MAX(last_seen_at) AS fresh FROM notices").first<{ fresh: string | null }>();
    if (!row?.fresh || Date.now() - Date.parse(row.fresh) > 26 * 60 * 60_000) return null;
    freshCheckedAt.set(db, Date.now());
    return db;
  } catch { return null; }
}

/**
 * The ways a Greek word may be stored. The full-text index drops the accents of Latin letters but not of Greek ones, and
 * KIMDIS titles are mostly capitals without accents: "καθαρισμού" and "ΚΑΘΑΡΙΣΜΟΥ" each found only their own half.
 */
export function greekForms(term: string): string[] {
  if (!/\p{Script=Greek}/u.test(term)) return [term];
  const bare = term.toLocaleLowerCase("el").normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
  const accents: Record<string, string> = { α: "ά", ε: "έ", η: "ή", ι: "ί", ο: "ό", υ: "ύ", ω: "ώ" };
  const forms = [...bare].flatMap((letter, i) => (accents[letter] ? [bare.slice(0, i) + accents[letter] + bare.slice(i + 1)] : []));
  // A Greek word carries its accent on one of its last three syllables, and a prefix may end before it.
  return [...new Set([term.toLocaleLowerCase("el"), bare, ...forms.slice(-6)])];
}

export function ftsQuery(q: string): string {
  return (q.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 8).map((term) => {
    const forms = greekForms(term).map((form) => `"${form}"*`);
    return forms.length > 1 ? `(${forms.join(" OR ")})` : forms[0];
  }).join(" AND ");
}

function filters(p: SearchParams, sources: SourceKey[], prefix: string): { sql: string; values: unknown[] } {
  const where = [`${prefix}published_at >= ?`];
  const values: unknown[] = [dateAgo(p.days)];
  if (sources.length) { where.push(`${prefix}source IN (${sources.map(() => "?").join(",")})`); values.push(...sources); }
  else where.push("0");
  if (p.country) { where.push(`${prefix}country = ?`); values.push(p.country); }
  if (p.cpv) {
    // `cpv` holds a JSON list of eight-digit codes, so a code starts right after a quote. (json_each found the same
    // notices, but D1 billed one more row for every code of every notice in the window.)
    where.push(`instr(${prefix}cpv, ?) > 0`); values.push(`"${cpvPrefix(p.cpv)}`);
  }
  // The dates come from here, not from SQL's date('now'), so that every part of a query has one clock.
  if (p.deadline === "open") { where.push(`${prefix}status = 'open'`, `${prefix}deadline_at >= ?`); values.push(dateAgo(0)); }
  if (p.deadline === "48h" || p.deadline === "7d") {
    where.push(`${prefix}deadline_at >= ?`, `${prefix}deadline_at <= ?`);
    values.push(dateAgo(0), dateAgo(p.deadline === "48h" ? -2 : -7));
  }
  if (p.minValueEur != null) { where.push(`${prefix}value_eur >= ?`); values.push(p.minValueEur); }
  if (p.maxValueEur != null) { where.push(`${prefix}value_eur <= ?`); values.push(p.maxValueEur); }
  return { sql: where.join(" AND "), values };
}

/** The notices with these ids, in this order; null when one of them is not there (any more). */
async function noticesById(db: D1Database, ids: string[]): Promise<StoredRow[] | null> {
  if (!ids.length) return [];
  const found = await db.prepare(`SELECT id, payload, value_eur FROM notices WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<StoredRow & { id: string }>();
  const byId = new Map(found.results.map((row) => [row.id, row]));
  const rows = ids.flatMap((id) => byId.get(id) ?? []);
  return rows.length === ids.length ? rows : null;
}

/** Makes the stored listing pages and the ranked buyers (./lists.ts). Runs after each ingest; throws when the database fails. */
export async function rebuildLists(db: D1Database, window?: ArchiveWindow): Promise<number> {
  return storeLists(db, window ?? await readWindow(db), await rankBuyers(db, BUYERS_SHOWN));
}

/** How many notices the search finds for the last 7 days and for deadlines within 7 days; null when the archive cannot say. */
export async function archiveTotals(dbInput?: D1Database): Promise<ArchiveTotals | null> {
  const db = await usableDb(dbInput);
  return db && storedTotals(db, () => rebuildLists(db));
}

export async function storedSearch(p: SearchParams, dbInput?: D1Database, only?: SourceKey[]): Promise<SearchResult | null> {
  const started = Date.now();
  const db = await usableDb(dbInput);
  if (!db) return null;
  const sources = (only ?? SOURCE_KEYS).filter((s) => p.source === "all" || p.source === s);
  const f = filters(p, sources, "n.");
  const query = ftsQuery(p.q);
  const join = query ? "JOIN notices_fts f ON f.rowid = n.rowid" : "";
  const match = query ? " AND notices_fts MATCH ?" : "";
  const matchValues = query ? [query] : [];
  // Country, CPV and country x CPV pages, the home page and /tenders: answered from the lists made at the ingest.
  const plain = !query && p.deadline === "any" && p.minValueEur == null && p.maxValueEur == null;
  const list = plain ? await storedList(db, { ...p, sources }, () => rebuildLists(db)) : null;
  try {
    // Without a current list, or with one that names a notice that is gone, ask the archive itself.
    const kept = list?.ids ? await noticesById(db, list.ids) : null;
    const total = list && (kept || !list.ids) ? list.total
      : Number((await db.prepare(`SELECT COUNT(*) AS total FROM notices n ${join} WHERE ${f.sql}${match}`).bind(...f.values, ...matchValues).first<{ total: number }>())?.total ?? 0);
    // Someone who asks for near deadlines wants the nearest first.
    const first = p.deadline === "48h" || p.deadline === "7d" ? "n.deadline_at, " : "";
    const rows = kept ?? (await db.prepare(`SELECT n.payload, n.value_eur FROM notices n ${join} WHERE ${f.sql}${match} ORDER BY ${first}n.published_at DESC, n.id DESC LIMIT ? OFFSET ?`)
      .bind(...f.values, ...matchValues, pageSize, (p.page - 1) * pageSize).all<StoredRow>()).results;
    const items = reconcileNotices(rows.map(rowNotice));
    const health: SearchResult["health"] = {};
    for (const source of sources) {
      if (p.cpv && !SOURCES[source].supportsCpv) health[source] = { status: "excluded", count: 0, message: "Source does not use CPV codes" };
      else health[source] = { status: "ok", count: items.filter((n) => n.source === source).length, coverage: ARCHIVE };
    }
    return { items, health, fetchedAt: new Date().toISOString(), durationMs: Date.now() - started, params: p, storage: "database", total, pageSize, hasNext: p.page * pageSize < total };
  } catch (error) {
    console.error("Stored search failed; using live official sources", error);
    return null;
  }
}

/** Notices each publisher sends per page (./sources.ts). World Bank gives no usable total, the UK feed no second page. */
const LIVE_PAGE: Record<SourceKey, number> = { ted: 50, fr: 40, gr: 50, wb: 50, sam: 50, uk: pageSize };
/** A result from the publishers themselves. The number of all matches is known only when they are all on this page. */
function liveResult(live: SearchResult, page: number, moreStored = false): SearchResult {
  const more = moreStored || Object.entries(live.health).some(([source, h]) => {
    if (h.coverage === ARCHIVE) return false; // its pages are counted by storedSearch
    const size = LIVE_PAGE[source as SourceKey];
    return h.total != null ? h.total > page * size : source === "wb" && h.count >= size;
  });
  return { ...live, storage: "live", ...(page === 1 && !more ? { total: live.items.length } : {}), pageSize: live.items.length || pageSize, hasNext: more };
}

export async function searchWithStore(p: SearchParams, env: AtlasEnv, only?: SourceKey[]): Promise<SearchResult> {
  const stored = await storedSearch(p, env.DB, only);
  if (!stored) return liveResult(await collect(p, env, only), p.page);
  // Without the key, "0 notices" would read as "the US publishes none".
  if (!env.SAM_GOV_API_KEY && stored.health.sam?.count === 0) stored.health.sam = { status: "not-configured", count: 0, message: SAM_OFF };
  return stored;
}

/**
 * The same search asked of the publishers themselves. The archive keeps only the newest notices of each run, while TED,
 * BOAMP and KIMDIS search all of theirs. What a register cannot search comes from the archive: anything in the UK feed,
 * and CPV divisions in BOAMP (no CPV field) and KIMDIS (it finds only the exact code, not the codes below it).
 */
export async function searchPublishers(p: SearchParams, env: AtlasEnv): Promise<SearchResult> {
  const country: Partial<Record<SourceKey, string>> = { uk: "GBR", fr: "FRA", gr: "GRC" };
  const own = (p.cpv ? ["uk", "fr", "gr"] as const : ["uk"] as const).filter((s) => (p.source === "all" || p.source === s) && (!p.country || p.country === country[s]));
  const stored = own.length ? await storedSearch(p, env.DB, [...own]) : null;
  const live = await collect(p, env, stored ? SOURCE_KEYS.filter((s) => !own.some((o) => o === s)) : undefined);
  if (stored) {
    live.items = reconcileNotices([...live.items, ...stored.items])
      .sort((a, b) => (p.deadline === "48h" || p.deadline === "7d" ? (a.deadlineAt ?? "").localeCompare(b.deadlineAt ?? "") : 0) || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
    Object.assign(live.health, stored.health);
  }
  return liveResult(live, p.page, stored?.hasNext);
}

/** The stored notice, or null when there is none. Throws when D1 fails, so "absent" and "unknown" stay apart. */
export async function lookupStoredNotice(source: string, id: string, db?: D1Database): Promise<Notice | null> {
  if (!db) return null;
  const row = await db.prepare("SELECT payload, value_eur FROM notices WHERE source = ? AND notice_id = ?").bind(source, id).first<{ payload: string; value_eur: number | null }>();
  return row ? rowNotice(row) : null;
}

export async function storedNotice(source: string, id: string, db?: D1Database): Promise<Notice | null> {
  try { return await lookupStoredNotice(source, id, db); } catch { return null; }
}

/**
 * A tender page's notice: the publisher's live record first, then the stored one. `known` is false when the
 * live lookup found nothing and the database could not be asked, so the caller must not remember the miss.
 */
export async function resolveNotice(source: string, id: string, live: () => Promise<Notice | null>, db?: D1Database): Promise<{ notice: Notice | null; known: boolean }> {
  const fresh = await live();
  if (fresh) return { notice: fresh, known: true };
  try { return { notice: await lookupStoredNotice(source, id, db), known: true }; }
  catch { return { notice: null, known: false }; }
}

export async function upsertNotices(db: D1Database, notices: Notice[]): Promise<number> {
  if (!notices.length) return 0;
  const now = new Date().toISOString();
  const statements = notices.map((n) => db.prepare(`INSERT INTO notices (
    id, source, notice_id, title, description, buyer, buyer_slug, country, published_at, updated_at, deadline_at,
    value, currency, value_eur, cpv, status, url, payload, last_seen_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, buyer=excluded.buyer, buyer_slug=excluded.buyer_slug,
    country=excluded.country, published_at=excluded.published_at, updated_at=excluded.updated_at,
    deadline_at=excluded.deadline_at, value=excluded.value, currency=excluded.currency, value_eur=excluded.value_eur,
    cpv=excluded.cpv, status=excluded.status, url=excluded.url, payload=excluded.payload, last_seen_at=excluded.last_seen_at
  WHERE excluded.payload IS NOT notices.payload OR excluded.value_eur IS NOT notices.value_eur`)
    .bind(n.id, n.source, n.noticeId, n.title, n.description, n.buyer, n.buyer ? buyerSlug(n.buyer) : null, n.country, n.publishedAt, n.updatedAt, n.deadlineAt, n.value, n.currency, n.valueEur ?? null, json(n.cpv), n.status, n.url, json(n), now));
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  // An unchanged notice is not rewritten: the ingest re-reads the same 7-day window four times a day, and every
  // rewrite also rewrote seven indexes and the full-text entry (D1 caps rows written per day on the free plan).
  // Freshness is therefore stamped on one row; usableDb() and the outage guard read MAX(last_seen_at).
  await db.prepare("UPDATE notices SET last_seen_at = ? WHERE id = ?").bind(now, notices[0]!.id).run();
  return notices.length;
}

export async function ingestIncremental(env: AtlasEnv): Promise<{ stored: number; sources: Record<string, number | string> }> {
  if (!env.DB) throw new Error("Cloudflare D1 is not configured");
  const rates = await officialEuroRates();
  const report: Record<string, number | string> = {};
  let stored = 0;
  for (const source of SOURCE_KEYS) {
    let sourceCount = 0;
    try {
      const pages = source === "uk" ? 1 : 3;
      for (let page = 1; page <= pages; page++) {
        const result = await collect({ q: "", source, country: "", days: 7, page, cpv: "", deadline: "any" }, env, [source]);
        // collect() records publisher failures in health instead of throwing; surface them in the report.
        const h = result.health?.[source];
        if (!result.items.length && h && h.status !== "ok") throw new Error(`${h.status}: ${h.message ?? "no message"}`);
        const notices = result.items.map((n) => ({ ...n, valueEur: toEur(n.value, n.currency, rates) }));
        sourceCount += await upsertNotices(env.DB, notices);
        if (result.items.length < 20) break;
      }
      report[source] = sourceCount;
      stored += sourceCount;
    } catch (error) { report[source] = error instanceof Error ? error.message.slice(0, 120) : "Ingestion failed"; }
  }
  return { stored, sources: report };
}

// The sitemap's queries (this one and ./lists.ts readWindow) throw when D1 fails. They used to return an empty result
// instead, which published a sitemap without a single notice whenever the database was unavailable. See ./sitemap.ts.
/** A sitemap may list 50,000 addresses. The newest notices go in; this leaves room for the static, country and CPV pages. */
export const SITEMAP_NOTICES = 48_000;
export async function sitemapNoticeRows(db?: D1Database): Promise<{ source: string; notice_id: string; updated_at: string | null; published_at: string | null }[]> {
  if (!db) return [];
  const rows = await db.prepare(`SELECT source, notice_id, updated_at, published_at FROM notices
    WHERE title <> 'Untitled notice' AND buyer IS NOT NULL AND url IS NOT NULL
      AND (deadline_at IS NOT NULL OR value IS NOT NULL OR cpv <> '[]')
    ORDER BY COALESCE(updated_at, published_at) DESC, id LIMIT ${SITEMAP_NOTICES}`).all<{ source: string; notice_id: string; updated_at: string | null; published_at: string | null }>();
  return rows.results;
}

// The sitemap must list only listing pages that are indexable when Google fetches them. The pages count notices
// by published_at within 30 days, from their own sources (routes/countries.*, routes/cpv.$code.tsx), at render
// time; the sitemap is rebuilt every 6 hours. So it counts the same way over 29 days: a listed page keeps
// clearing the 5-notice bar for at least a day after the rebuild.
const SITEMAP_DAYS = 29;
/** The sources each country's pages read: all of them for /countries/x/tenders, LISTING_SOURCES only for x CPV. */
const countrySources = (iso3: string, listing: boolean): Set<string> => {
  const own = COUNTRIES.find((c) => c.iso3 === iso3)?.sources ?? [];
  return new Set(listing ? own.filter((s) => LISTING_SOURCES.includes(s)) : own);
};

/** Country x CPV pages with at least 5 notices, and the newest change in each. */
export function sitemapHubs(window: ArchiveWindow): { country: string; division: string; lastmod: string | null }[] {
  const since = dateAgo(SITEMAP_DAYS);
  const hubs = new Map<string, { country: string; division: string; lastmod: string | null; count: number }>();
  for (const r of window.rows) {
    if (r.published_at < since || !r.country || !countrySources(r.country, true).has(r.source)) continue;
    const changed = r.updated_at ?? r.published_at;
    for (const d of divisions(r.cpv)) {
      const key = `${r.country}:${d}`;
      const hub = hubs.get(key) ?? { country: r.country, division: `${d}000000`, lastmod: null, count: 0 };
      hub.count++;
      if (!hub.lastmod || changed > hub.lastmod) hub.lastmod = changed;
      hubs.set(key, hub);
    }
  }
  return [...hubs.values()].filter((h) => h.count >= 5)
    .sort((a, b) => a.country.localeCompare(b.country) || a.division.localeCompare(b.division))
    .map(({ country, division, lastmod }) => ({ country, division, lastmod }));
}

/**
 * Countries (ISO3) and CPV divisions with at least 5 notices: counted the way the country and CPV pages count
 * before they allow indexing (see SITEMAP_DAYS).
 */
export function sitemapListingCoverage(window: ArchiveWindow): { countries: Set<string>; divisions: Set<string> } {
  const since = dateAgo(SITEMAP_DAYS);
  const perCountry = new Map<string, number>(), perDivision = new Map<string, number>();
  for (const r of window.rows) {
    if (r.published_at < since) continue;
    if (r.country && countrySources(r.country, false).has(r.source)) perCountry.set(r.country, (perCountry.get(r.country) ?? 0) + 1);
    if (LISTING_SOURCES.includes(r.source)) for (const d of divisions(r.cpv)) perDivision.set(d, (perDivision.get(d) ?? 0) + 1);
  }
  const enough = (counts: Map<string, number>) => [...counts].filter(([, c]) => c >= 5).map(([k]) => k);
  return { countries: new Set(enough(perCountry)), divisions: new Set(enough(perDivision).map((d) => `${d}000000`)) };
}

/** Newest open notices read per country for "Related tenders". */
export const RELATED_POOL = 100;

/**
 * Up to `limit` stored notices related to one tender: other notices from the same buyer first, then
 * open notices in the same country and CPV division. Excludes the tender itself. Empty when D1 is unavailable.
 */
export async function relatedStored(n: { source: string; noticeId: string; buyer: string | null; country: string | null; cpv: string[] }, db?: D1Database, limit = 6): Promise<Notice[]> {
  if (!db) return [];
  try {
    const self = `${n.source}:${n.noticeId}`;
    const seen = new Set([self]);
    const out: Notice[] = [];
    const take = (rows: { payload: string; value_eur: number | null }[]) => {
      for (const r of rows) { const x = rowNotice(r); const k = `${x.source}:${x.noticeId}`; if (!seen.has(k) && out.length < limit) { seen.add(k); out.push(x); } }
    };
    if (n.buyer) {
      const rows = await db.prepare("SELECT payload, value_eur FROM notices WHERE buyer_slug = ? ORDER BY published_at DESC LIMIT 8").bind(buyerSlug(n.buyer)).all<{ payload: string; value_eur: number | null }>();
      take(rows.results);
    }
    const division = n.cpv[0]?.slice(0, 2);
    if (out.length < limit && n.country) {
      const country = n.country;
      // One bounded read per country, shared by every tender page of that country; the CPV division is matched
      // here. The earlier per-division query walked a whole country's notices whenever a division was rare,
      // once for each of the ~1,300 country x division pairs.
      const rows = await sharedCached(`open:${country}`, STORED_TTL, async () => (await db.prepare(
        "SELECT payload, value_eur FROM notices WHERE country = ? AND status = 'open' ORDER BY published_at DESC LIMIT ?")
        .bind(country, RELATED_POOL).all<{ payload: string; value_eur: number | null }>()).results);
      take(rows.filter((r) => { const x = rowNotice(r); return x.status === "open" && (!division || x.cpv.some((code) => code.slice(0, 2) === division)); }));
    }
    return out;
  } catch { return []; }
}

export interface BuyerSummary { slug: string; name: string; count: number; open: number; countries: number }
export interface BuyerProfile extends BuyerSummary { notices: Notice[]; categories: { code: string; count: number }[]; disclosedValueEur: number | null }

/** Buyers listed on /buyers. */
const BUYERS_SHOWN = 200;

/**
 * The buyers with the most notices. Walks the whole archive: run at the ingest, not per page view. A slug ends in a
 * hash of the buyer's name, so grouping by slug (in index order) is grouping by buyer.
 */
async function rankBuyers(db: D1Database, limit: number): Promise<BuyerSummary[]> {
  const rows = await db.prepare(`SELECT buyer_slug AS slug, buyer AS name, COUNT(*) AS count,
    SUM(CASE WHEN status = 'open' AND (deadline_at IS NULL OR deadline_at >= date('now')) THEN 1 ELSE 0 END) AS open,
    COUNT(DISTINCT country) AS countries FROM notices WHERE buyer IS NOT NULL AND buyer_slug IS NOT NULL
    GROUP BY buyer_slug ORDER BY count DESC, buyer LIMIT ?`).bind(limit).all<BuyerSummary>();
  return rows.results;
}

export async function listStoredBuyers(db: D1Database | undefined, limit = BUYERS_SHOWN): Promise<BuyerSummary[] | null> {
  if (!db) return null;
  const stored = limit <= BUYERS_SHOWN ? await storedBuyers<BuyerSummary>(db) : null;
  if (stored) return stored.slice(0, limit);
  try { return await rankBuyers(db, limit); } catch { return null; }
}

export async function storedBuyer(slug: string, db?: D1Database): Promise<BuyerProfile | null> {
  if (!db) return null;
  try {
    const rows = await db.prepare("SELECT payload, value_eur FROM notices WHERE buyer_slug = ? ORDER BY published_at DESC LIMIT 5000").bind(slug).all<{ payload: string; value_eur: number | null }>();
    if (!rows.results.length) return null;
    const notices = rows.results.map(rowNotice);
    const first = notices[0]!;
    const categoryCounts = new Map<string, number>();
    let value = 0; let hasValue = false;
    for (const n of notices) {
      for (const code of n.cpv) { const division = `${code.slice(0, 2)}000000`; categoryCounts.set(division, (categoryCounts.get(division) ?? 0) + 1); }
      if (n.valueEur != null) { value += n.valueEur; hasValue = true; }
    }
    return { slug, name: first.buyer!, count: notices.length, open: notices.filter((n) => n.status === "open").length,
      countries: new Set(notices.map((n) => n.country).filter(Boolean)).size, notices: notices.slice(0, 100),
      categories: [...categoryCounts].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count).slice(0, 8),
      disclosedValueEur: hasValue ? Math.round(value) : null };
  } catch { return null; }
}
