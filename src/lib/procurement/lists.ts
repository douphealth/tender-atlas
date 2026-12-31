// The first page of every listing, worked out once after each ingest and kept in `site_cache`.
//
// Why: a country, CPV or country x CPV page used to run COUNT(*) and SELECT over the whole 30-day window, and D1
// bills every row a query walks: about 60,000 rows for one CPV page, in every data centre, every three hours.
// The archive changes only at the ingest, so one walk per ingest finds the answer for all of these pages:
// which notices, in which order, and how many. A page view then reads its list and those (at most 50) notices.
//
// What is kept is the answer the queries in ./store.ts give, never an estimate: ids in the queries' own order and
// a count per publication day, so the moving 30-day window stays exact between ingests. Whenever a list is
// missing, older than the archive or does not add up, the caller runs those queries as before.
import { COUNTRIES, SOURCE_KEYS, type SourceKey } from "./catalog";
import { cpvPrefix } from "./sources";
import type { D1Database } from "./store";

export const LIST_DAYS = 30;
/** The sources of the CPV and country x CPV pages (routes/cpv.$code.tsx, routes/countries.$code.cpv.$cpv.tsx). */
export const LISTING_SOURCES: readonly SourceKey[] = ["ted", "fr", "gr", "uk"];
const HOME_SOURCES: readonly SourceKey[] = ["ted", "fr", "wb"]; // routes/index.tsx
/** Ids kept per list: one page. */
const FIRST_PAGE = 50;
/** Ids kept for the unfiltered /tenders, whose "Next page" links lead through the whole window. */
const ALL_PAGES = 20_000;
/**
 * An ingest stamps the archive after every publisher page and rebuilds the lists at its end. For this long after a
 * stamp the previous lists still count as current; later they are out of date (the rebuild failed or never ran).
 */
const INGEST_MS = 5 * 60_000;
/** Lists more than this older than the archive missed a whole ingest, so they are not used while the next one runs. */
const MISSED_MS = 9 * 3600_000;
/** How often a page view may rebuild missing or outdated lists, across all isolates. */
const RETRY_MS = 3600_000;

const PREFIX = "lists:v1:";
const BUYERS_KEY = `${PREFIX}buyers`;
const COUNTS_KEY = `${PREFIX}counts`;
/** Days of deadlines kept for the count of notices due soon: the 7 days asked for, and what may pass until the next ingest. */
const DUE_DAYS = 9;
const TURN_KEY = "lists-turn:v1";
const dateAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

/** One notice of the window, as the lists and the sitemap's listing pages need it. */
export interface WindowRow { source: SourceKey; notice_id: string; country: string | null; published_at: string; updated_at: string | null; cpv: string; deadline_at?: string | null }
export interface ArchiveWindow {
  /** MAX(last_seen_at) before the rows were read: anything ingested later makes these rows out of date. */
  seen: string | null;
  from: string;
  rows: WindowRow[];
}

/** Every notice published in the last 30 days: the one walk behind the lists and the sitemap's listing pages. */
export async function readWindow(db: D1Database): Promise<ArchiveWindow> {
  const from = dateAgo(LIST_DAYS);
  const stamp = await db.prepare("SELECT MAX(last_seen_at) AS seen FROM notices").first<{ seen: string | null }>();
  const rows = await db.prepare("SELECT source, notice_id, country, published_at, updated_at, cpv, deadline_at FROM notices WHERE published_at >= ?").bind(from).all<WindowRow>();
  return { seen: stamp?.seen ?? null, from, rows: rows.results };
}

/** The CPV divisions (first two digits) in a notice's stored `cpv` column, each once. */
export const divisions = (cpv: string): string[] => (cpv === "[]" ? [] : [...new Set((JSON.parse(cpv) as string[]).map((code) => code.slice(0, 2)))]);

/** Notice ids, newest first, and how many notices each publication day has (all of them, also past the ids kept). */
interface List { ids: string[]; days: [string, number][] }
interface Doc { seen: string; from: string; lists: Record<string, List> }
interface Spec { key: string; country: string | null; sources: ReadonlySet<string>; base: boolean; byDivision: boolean; keep: number }

const sourceKey = (sources: readonly SourceKey[]) => SOURCE_KEYS.filter((s) => sources.includes(s)).join("+");
const docKey = (country: string, division: string, sources: readonly SourceKey[]) => `${PREFIX}${country || (division ? "cpv" : "all")}:${sourceKey(sources)}`;

/** One row per country (or for all of them) and set of publishers. Inside: "" for every sector, "45" for one. */
function specs(): Spec[] {
  const out = new Map<string, Spec>();
  const add = (country: string, division: string, sources: readonly SourceKey[], keep = FIRST_PAGE) => {
    if (!sources.length) return;
    const key = docKey(country, division, sources);
    out.set(key, { key, country: country || null, sources: new Set(sources), base: !division, byDivision: Boolean(country || division), keep });
  };
  add("", "", SOURCE_KEYS, ALL_PAGES);
  add("", "", HOME_SOURCES);
  add("", "cpv", LISTING_SOURCES);
  add("", "cpv", SOURCE_KEYS);
  for (const c of COUNTRIES) {
    add(c.iso3, "", c.sources);
    add(c.iso3, "", c.sources.filter((s) => LISTING_SOURCES.includes(s)));
    add(c.iso3, "", SOURCE_KEYS);
  }
  return [...out.values()];
}

/** The rows to store, each as [key, JSON]. */
export function listDocs(window: ArchiveWindow): [string, string][] {
  if (!window.seen) return [];
  // The queries' ORDER BY published_at DESC, id DESC. Ids are "source:notice id" (./sources.ts normalize).
  const rows = window.rows.map((r) => ({ id: `${r.source}:${r.notice_id}`, source: r.source, country: r.country, day: r.published_at, divisions: divisions(r.cpv) }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const byCountry = new Map<string | null, typeof rows>();
  for (const row of rows) { const own = byCountry.get(row.country); if (own) own.push(row); else byCountry.set(row.country, [row]); }
  return specs().map((spec) => {
    const lists: Record<string, List> = {};
    const add = (name: string, id: string, day: string) => {
      const list = (lists[name] ??= { ids: [], days: [] });
      if (list.ids.length < spec.keep) list.ids.push(id);
      const last = list.days[list.days.length - 1];
      if (last?.[0] === day) last[1]++; else list.days.push([day, 1]);
    };
    for (const row of spec.country ? byCountry.get(spec.country) ?? [] : rows) {
      if (!spec.sources.has(row.source)) continue;
      if (spec.base) add("", row.id, row.day);
      if (spec.byDivision) for (const division of row.divisions) add(division, row.id, row.day);
    }
    return [spec.key, JSON.stringify({ seen: window.seen!, from: window.from, lists } satisfies Doc)];
  });
}

/** For the two totals on the home page: notices per publication day, and those with a near deadline per publication day and deadline. */
interface Counts { seen: string; from: string; until: string; days: [string, number][]; due: [string, string, number][]; sources?: SourceCoverage }
/** What the archive holds of each publisher: notices of the last 30 days, and the day of the newest one. */
export type SourceCoverage = Partial<Record<SourceKey, { count: number; newest: string }>>;
function countsDoc(window: ArchiveWindow, now = Date.now()): Counts {
  const today = new Date(now).toISOString().slice(0, 10), until = new Date(now + DUE_DAYS * 86400000).toISOString().slice(0, 10);
  const days = new Map<string, number>(), due = new Map<string, number>(), sources: SourceCoverage = {};
  for (const { source, published_at: day, deadline_at: deadline } of window.rows) {
    days.set(day, (days.get(day) ?? 0) + 1);
    const own = (sources[source] ??= { count: 0, newest: "" });
    own.count++;
    if (day > own.newest && day <= today) own.newest = day;
    if (deadline && deadline >= today && deadline <= until) due.set(`${day} ${deadline}`, (due.get(`${day} ${deadline}`) ?? 0) + 1);
  }
  return { seen: window.seen!, from: window.from, until, days: [...days], due: [...due].map(([key, n]) => { const [day, deadline] = key.split(" ") as [string, string]; return [day, deadline, n]; }), sources };
}

/** Stores the lists of this window, the ranked buyers and the counts for the two totals, all or nothing. Throws when the database fails. */
export async function storeLists(db: D1Database, window: ArchiveWindow, buyers: unknown[]): Promise<number> {
  const docs = listDocs(window);
  if (!docs.length) return 0; // an empty archive: the live publishers answer
  const now = new Date().toISOString();
  const put = "INSERT INTO site_cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at";
  await db.batch([...docs, [BUYERS_KEY, JSON.stringify({ seen: window.seen, buyers })] as const, [COUNTS_KEY, JSON.stringify(countsDoc(window))] as const].map(([key, value]) => db.prepare(put).bind(key, value, now)));
  return docs.length;
}

type State = "current" | "outdated" | "ingest running";
/** A stored copy and whether it still matches the archive. Two indexed rows. Throws when the database fails. */
async function readCopy<T extends { seen: string }>(db: D1Database, key: string, now: number): Promise<{ state: State; copy: T | null }> {
  const row = await db.prepare("SELECT (SELECT MAX(last_seen_at) FROM notices) AS seen, (SELECT value FROM site_cache WHERE key = ?) AS value")
    .bind(key).first<{ seen: string | null; value: string | null }>();
  const copy = row?.value ? (JSON.parse(row.value) as T) : null;
  if (!row?.seen) return { state: "outdated", copy: null };
  if (copy?.seen === row.seen) return { state: "current", copy };
  const archive = Date.parse(row.seen);
  if (now - archive >= INGEST_MS) return { state: "outdated", copy: null };
  return { state: "ingest running", copy: copy && archive - Date.parse(copy.seen) < MISSED_MS ? copy : null };
}

/** True for one caller an hour, whichever isolate it runs in: a rebuild that keeps failing must not cost more than it saves. */
async function takeTurn(db: D1Database, now: number): Promise<boolean> {
  const row = await db.prepare(`INSERT INTO site_cache (key, value, updated_at) VALUES (?, '', ?)
    ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at WHERE site_cache.updated_at <= ? RETURNING key`)
    .bind(TURN_KEY, new Date(now).toISOString(), new Date(now - RETRY_MS).toISOString()).first();
  return row != null;
}

export interface ListQuery { country: string; cpv: string; days: number; page: number; sources: readonly SourceKey[] }

/**
 * The answer to an unfiltered listing: how many notices match, and the ids of the asked page (null when that page
 * is not kept). Null when there is no current list, and the caller must run the queries. Never throws.
 * `rebuild` makes the lists when they are missing or outdated: after a deploy, or when the ingest could not.
 */
export async function storedList(db: D1Database, q: ListQuery, rebuild: () => Promise<unknown>, now = Date.now()): Promise<{ total: number; ids: string[] | null } | null> {
  const division = q.cpv ? cpvPrefix(q.cpv) : "";
  const since = dateAgo(q.days);
  if (division.length > 2 || q.days > LIST_DAYS || !q.sources.length) return null;
  const key = docKey(q.country, division, q.sources);
  try {
    let found = await readCopy<Doc>(db, key, now);
    if (found.state === "outdated" && specs().some((s) => s.key === key) && (await takeTurn(db, now))) {
      await rebuild();
      found = await readCopy<Doc>(db, key, now);
    }
    const { copy } = found;
    if (!copy || copy.from > since) return null;
    const list = copy.lists[division] ?? { ids: [], days: [] };
    const total = list.days.reduce((sum, [day, count]) => (day >= since ? sum + count : sum), 0);
    const start = (q.page - 1) * FIRST_PAGE, end = Math.min(start + FIRST_PAGE, total);
    return { total, ids: start >= end ? [] : end <= list.ids.length ? list.ids.slice(start, end) : null };
  } catch (error) {
    console.error("Stored lists unavailable; running the listing queries", error);
    return null;
  }
}

/** The ranked buyers kept at the last ingest, or null when there is no current copy. Never throws. */
export async function storedBuyers<T>(db: D1Database, now = Date.now()): Promise<T[] | null> {
  try { return (await readCopy<{ seen: string; buyers: T[] }>(db, BUYERS_KEY, now)).copy?.buyers ?? null; } catch { return null; }
}

export interface ArchiveTotals {
  /** What /tenders?days=7 finds. */
  week: number;
  /** What /tenders?deadline=7d finds: a deadline within 7 days, published in the last 30. */
  due: number;
  /** Per publisher; missing until the first ingest after this was added. */
  sources?: SourceCoverage;
}
/** The two totals of the home page from the last ingest, or null when there is no current copy. Never throws. */
export async function storedTotals(db: D1Database, rebuild: () => Promise<unknown>, now = Date.now()): Promise<ArchiveTotals | null> {
  try {
    let found = await readCopy<Counts>(db, COUNTS_KEY, now);
    if (found.state === "outdated" && (await takeTurn(db, now))) {
      await rebuild();
      found = await readCopy<Counts>(db, COUNTS_KEY, now);
    }
    const { copy } = found;
    const day = (offset: number) => new Date(now + offset * 86400000).toISOString().slice(0, 10);
    if (!copy || copy.from > day(-LIST_DAYS) || copy.until < day(7)) return null;
    return {
      week: copy.days.reduce((sum, [published, n]) => (published >= day(-7) ? sum + n : sum), 0),
      due: copy.due.reduce((sum, [published, deadline, n]) => (published >= day(-LIST_DAYS) && deadline >= day(0) && deadline <= day(7) ? sum + n : sum), 0),
      ...(copy.sources ? { sources: copy.sources } : {}),
    };
  } catch (error) {
    console.error("Stored totals unavailable", error);
    return null;
  }
}
