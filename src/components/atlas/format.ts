export const fmtDate = (d: string | null) =>
  d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—";
export const fmtMoney = (v: number | null, c: string | null) =>
  v == null ? null : new Intl.NumberFormat("en-GB", { style: c ? "currency" : "decimal", currency: c || undefined, maximumFractionDigits: 0 }).format(v);
/** What to say when a form could not be sent. Only our own errors have words for a visitor; the browser's own
 *  ("Failed to fetch", "Load failed", "Unexpected token <") do not. */
export function failText(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (/failed to fetch|load failed|networkerror/i.test(error.message)) return "No connection. Check your internet and try again.";
  return error.name === "Error" ? error.message : fallback;
}
/** Calendar days (UTC) until the deadline: 0 on the day itself, below 0 when it is over. */
export function daysLeft(d: string | null): number | null {
  if (!d) return null;
  return Math.round((Date.parse(d + "T00:00:00Z") - new Date().setUTCHours(0, 0, 0, 0)) / 86400000);
}
