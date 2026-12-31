import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { SOURCES, countryByIso3 } from "@/lib/procurement/catalog";
import type { Notice, SearchResult } from "@/lib/procurement/sources";
import { buyerSlug } from "@/lib/procurement/reconcile";
import type { TenderSearch } from "./SearchForm";
import { daysLeft, fmtDate, fmtMoney } from "./format";

export function StatusPill({ n }: { n: Notice }) {
  const left = daysLeft(n.deadlineAt);
  // A kept copy of a page or of a saved notice can still say "open" on the day after its deadline.
  const status = n.status === "open" && left != null && left < 0 ? "deadline-passed" : n.status;
  const label = status === "awarded" ? "Awarded" : status === "cancelled" ? "Cancelled" : status === "deadline-passed" ? "Deadline passed"
    : left != null ? (left <= 0 ? "Closes today" : `${left} day${left === 1 ? "" : "s"} left`) : n.stage === "planning" ? "Planning" : "Deadline unknown";
  const tone = status === "open" && left != null && left <= 7 ? "bg-accent text-accent-foreground"
    : status === "open" ? "bg-success text-success-foreground" : "bg-muted text-muted-foreground";
  return <span className={`inline-flex shrink-0 items-center rounded-sm px-2 py-0.5 font-mono text-[11px] ${tone}`}>{label}</span>;
}

function TitleLink({ n }: { n: Notice }) {
  return <Link to="/tenders/$source/$id" params={{ source: n.source, id: n.noticeId }} className="[display:inline-block] font-medium text-foreground decoration-accent underline-offset-4 hover:text-accent hover:underline">{n.title}</Link>;
}

/** For every place where US notices would be while the owner's SAM.gov key is not set. */
export function SamNotice() {
  return <>SAM.gov is not connected to TenderAtlas yet, so notices from the United States are missing here. Search them on <a href="https://sam.gov" target="_blank" rel="noopener noreferrer" className="text-accent underline">SAM.gov</a> itself.</>;
}

export function TenderList({ items, empty }: { items: Notice[]; empty?: ReactNode }) {
  if (!items.length) return <div className="rounded-md border border-dashed border-border p-8 text-center text-muted-foreground">{empty ?? "No notices matched. Try fewer filters or a wider date range."}</div>;
  return (
    <ol className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
      {items.map((n) => {
        const money = fmtMoney(n.value, n.currency);
        const country = countryByIso3(n.country)?.name ?? n.countryName ?? n.country;
        return (
          <li key={n.id} className="group grid gap-1.5 p-4 transition hover:bg-secondary/45 sm:grid-cols-[1fr_auto] sm:gap-6 sm:p-5">
            <div className="min-w-0">
              <TitleLink n={n} />
              <p className="mt-1 truncate text-sm text-muted-foreground">
                {n.buyer ? <Link to="/buyers/$slug" params={{ slug: buyerSlug(n.buyer) }} className="[display:inline-block] py-0.5 hover:text-accent hover:underline">{n.buyer}</Link> : "Buyer not disclosed"}{country ? ` · ${country}` : ""}
              </p>
              <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                {SOURCES[n.source].label} · {n.noticeId} · published {fmtDate(n.publishedAt)}{n.cpv[0] ? ` · CPV ${n.cpv[0]}` : ""}{n.relatedNotices?.length ? ` · ${n.relatedNotices.length} matched register record` : ""}
              </p>
            </div>
            <div className="flex items-center gap-3 sm:flex-col sm:items-end sm:justify-center">
              <StatusPill n={n} />
              <span className="text-right">
                {money && <span className="block font-mono text-sm">{money}</span>}
                {n.valueEur != null && n.currency !== "EUR" && <span className="block font-mono text-[10px] text-muted-foreground">≈ {fmtMoney(n.valueEur, "EUR")} ECB</span>}
              </span>
              {n.deadlineAt && <span className="text-xs text-muted-foreground">Due {fmtDate(n.deadlineAt)}</span>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

const more = "inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary";
/** Below a listing page, which shows the newest notices only: the way to the others. */
export function MoreNotices({ result, search }: { result: SearchResult; search: TenderSearch }) {
  const all = result.storage === "database" && result.total != null && result.total > result.items.length ? result.total : null;
  return (
    <nav aria-label="More notices" className="flex flex-wrap gap-2">
      {all != null && <Link to="/tenders" search={search} className={more}>All {all.toLocaleString("en-GB")} notices</Link>}
      <Link to="/tenders" search={{ ...search, deadline: "open" }} className={more}>Only those still open</Link>
      <Link to="/tenders" search={{ ...search, live: true }} className={more}>Search the publishers directly</Link>
    </nav>
  );
}

export function SourceHealth({ result }: { result: SearchResult }) {
  const entries = Object.entries(result.health);
  if (!entries.length) return null;
  return (
    <details className="min-w-0 flex-1 rounded-md border border-border bg-card p-3 text-sm">
      <summary className="cursor-pointer text-muted-foreground">
        {result.items.length} notices · {result.storage === "database" ? "how many per publisher" : "which publishers answered"}
      </summary>
      <ul className="mt-3 grid gap-1.5 font-mono text-xs sm:grid-cols-2">
        {entries.map(([k, h]) => (
          <li key={k} className="flex justify-between gap-2">
            <span>{SOURCES[k as keyof typeof SOURCES].label}</span>
            <span className={h?.status === "ok" ? "text-success" : "text-muted-foreground"}>
              {h?.status === "ok" ? `${h.count} shown${h.total ? ` of ${h.total.toLocaleString("en-GB")}` : ""}` : h?.status === "not-configured" ? "not connected yet" : h?.status === "excluded" ? "has no CPV codes" : "no answer just now"}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-muted-foreground">Retrieved {new Date(result.fetchedAt).toUTCString()}. Every record links back to its official publisher.</p>
    </details>
  );
}
