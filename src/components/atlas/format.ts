export const fmtDate = (d: string | null) =>
  d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—";
export const fmtMoney = (v: number | null, c: string | null) =>
  v == null ? null : new Intl.NumberFormat("en-GB", { style: c ? "currency" : "decimal", currency: c || undefined, maximumFractionDigits: 0 }).format(v);
/** Calendar days (UTC) until the deadline: 0 on the day itself, below 0 when it is over. */
export function daysLeft(d: string | null): number | null {
  if (!d) return null;
  return Math.round((Date.parse(d + "T00:00:00Z") - new Date().setUTCHours(0, 0, 0, 0)) / 86400000);
}
