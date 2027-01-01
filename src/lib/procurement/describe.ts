// What a search asks for, in words: for the alert form, the alert emails and the hints above the results.
import { SOURCES, countryByIso3, isSourceKey } from "./catalog";
import type { SearchParams } from "./sources";

export interface SearchWords {
  q?: string | undefined; source?: string | undefined; country?: string | undefined; cpv?: string | undefined;
  deadline?: string | undefined; minValueEur?: number | undefined; maxValueEur?: number | undefined;
}
const euro = (v: number) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(v);
const DEADLINE: Record<string, string> = { open: "still open", "48h": "closing within 48 hours", "7d": "closing within 7 days" };

export function describeSearch(s: SearchWords): string {
  const parts = [
    s.q && `“${s.q}”`,
    s.country && (countryByIso3(s.country)?.name ?? s.country),
    s.source && isSourceKey(s.source) && SOURCES[s.source].label,
    s.cpv && `CPV ${s.cpv}`,
    s.deadline && DEADLINE[s.deadline],
    s.minValueEur != null && `from ${euro(s.minValueEur)}`,
    s.maxValueEur != null && `up to ${euro(s.maxValueEur)}`,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "all new notices";
}

/** "1 notice", "2 notices", "1,204 matching notices". */
export const countOf = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** Says so when a filter could not be used, instead of showing other results without a word. */
export function searchHints(asked: SearchWords, used: Pick<SearchParams, "cpv">): string[] {
  const hints: string[] = [];
  if (asked.q && !/[\p{L}\p{N}]/u.test(asked.q)) hints.push(`“${asked.q}” has no letters or numbers to search for, so the keywords are ignored.`);
  if (asked.cpv && !used.cpv) hints.push(`“${asked.cpv}” is not a valid CPV code, so this filter is off. Use 2 to 8 digits, for example 72 or 72000000; a check digit after a dash must be the right one.`);
  if (asked.minValueEur != null && asked.maxValueEur != null && asked.minValueEur > asked.maxValueEur) hints.push("The minimum value is higher than the maximum, so nothing can match.");
  return hints;
}

/** The search page with these filters. */
export function searchPath(s: SearchWords): string {
  const query = new URLSearchParams(Object.entries(s).flatMap(([k, v]) => (v == null || v === "" || k === "days" ? [] : [[k, String(v)]])));
  return `/tenders${query.size ? `?${query}` : ""}`;
}
