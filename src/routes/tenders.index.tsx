import { createFileRoute, Link } from "@tanstack/react-router";
import { searchTenders } from "@/lib/procurement/api";
import { SearchForm, type TenderSearch } from "@/components/atlas/SearchForm";
import { SamNotice, SourceHealth, TenderList } from "@/components/atlas/TenderList";
import { SOURCES, SOURCE_KEYS } from "@/lib/procurement/catalog";
import { countOf, searchHints } from "@/lib/procurement/describe";
import { AlertForm } from "@/components/atlas/AlertForm";
import { pageHead } from "@/lib/seo";
import { useWorkspace } from "@/lib/workspace";

// The router reads ?cpv=45000000 and ?q=2027 as numbers. Links from elsewhere (feeds, emails, typed by hand) come that way.
const str = (v: unknown) => ((typeof v === "string" || typeof v === "number") && String(v).trim() ? String(v).trim().slice(0, 100) : undefined);
const amount = (v: unknown) => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1e12 && v !== "" && v != null ? Number(v) : undefined;
export const Route = createFileRoute("/tenders/")({
  validateSearch: (s: Record<string, unknown>): TenderSearch => ({
    q: str(s["q"]), source: str(s["source"]), country: str(s["country"]), cpv: str(s["cpv"]),
    days: [7, 14, 60, 90].includes(Number(s["days"])) ? Number(s["days"]) : undefined,
    page: Number(s["page"]) > 1 ? Math.min(1000, Math.floor(Number(s["page"]))) : undefined,
    deadline: s["deadline"] === "open" || s["deadline"] === "48h" || s["deadline"] === "7d" ? s["deadline"] : undefined,
    minValueEur: amount(s["minValueEur"]), maxValueEur: amount(s["maxValueEur"]),
    live: s["live"] === true || s["live"] === "true" || s["live"] === 1 ? true : undefined,
  }),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => searchTenders({ data: { ...deps } }),
  head: ({ match, loaderData }) => {
    const filtered = Object.values(match.search ?? {}).some((v) => v !== undefined);
    return pageHead({
      title: "Search public tenders",
      description: `Search public procurement notices from TED, BOAMP, KIMDIS, Find a Tender${loaderData?.health.sam?.status === "ok" ? ", SAM.gov" : ""} and the World Bank by keyword, buyer, country, CPV, deadline and value.`,
      path: "/tenders",
      noindex: filtered,
    });
  },
  component: TendersPage,
});

const QUICK = [{ label: "All", deadline: undefined }, { label: "Still open", deadline: "open" }, { label: "Closing in 7 days", deadline: "7d" }] as const;

function TendersPage() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const ws = useWorkspace();
  const page = search.page ?? 1;
  const live = data.storage !== "database";
  // Asked only for US notices, which are not there yet: nothing to look for elsewhere, and an alert would stay silent.
  const samOff = data.health.sam?.status === "not-configured" && (search.source === "sam" || search.country === "USA");
  const hints = searchHints(search, data.params);
  const answered = SOURCE_KEYS.filter((k) => data.health[k]?.status === "ok");
  const searched = answered.filter((k) => data.health[k]?.coverage !== "TenderAtlas archive").map((k) => SOURCES[k].label).join(", ");
  const kept = answered.filter((k) => data.health[k]?.coverage === "TenderAtlas archive").map((k) => SOURCES[k].label).join(", ");
  const filtered = Object.entries(search).some(([k, v]) => v !== undefined && k !== "q" && k !== "page" && k !== "live");
  const feedQuery = new URLSearchParams(Object.fromEntries(Object.entries(search).filter(([k, v]) => v !== undefined && k !== "live").map(([k, v]) => [k, String(v)]))).toString();
  return (
    <div className="mx-auto max-w-6xl px-4 py-10">
      <div className="flex flex-wrap items-end justify-between gap-3"><div><p className="eyebrow">Official-source intelligence</p><h1 className="mt-1 text-4xl font-semibold">Public tenders</h1></div><a href={`/tenders.rss${feedQuery ? `?${feedQuery}` : ""}`} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary">RSS feed</a></div>
      <div className="mt-6"><SearchForm key={JSON.stringify(search)} initial={search} /></div>
      <nav aria-label="Quick filters" className="mt-4 flex flex-wrap gap-2">
        {QUICK.map(({ label, deadline }) => (
          <Link key={label} to="/tenders" search={{ ...search, deadline, page: undefined }} aria-current={search.deadline === deadline ? "true" : undefined}
            className={`inline-flex min-h-11 items-center rounded-full border px-4 text-sm transition hover:border-accent ${search.deadline === deadline ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card"}`}>{label}</Link>
        ))}
      </nav>
      {hints.map((hint) => <p key={hint} role="status" className="mt-3 border-l-2 border-warning pl-3 text-sm">{hint}</p>)}
      <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
        <SourceHealth result={data} />
        <button disabled={!ws.ready} onClick={() => ws.saveSearch(search.q || "All tenders", Object.fromEntries(Object.entries(search).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])))} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary">Save this search</button>
      </div>
      <div className="mt-6 flex items-center justify-between gap-3"><p className="text-sm text-muted-foreground">{live ? `${countOf(data.items.length, "notice")} from the publishers themselves${data.hasNext ? ", more on the next page" : ""}` : `${countOf(data.total ?? data.items.length, "matching notice")} in the archive`}{search.deadline === "48h" || search.deadline === "7d" ? ", first deadline first" : ""}{!live && !samOff && data.items.length > 0 && <>. <Link to="/tenders" search={{ ...search, live: true, page: undefined }} className="inline-block py-2.5 text-accent underline underline-offset-4">Search the publishers directly</Link></>}</p>{page > 1 && <p className="font-mono text-xs">Page {page}</p>}</div>
      {live && <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-secondary/50 px-4 py-3 text-sm">
        <p className="min-w-0 flex-1 basis-64">{searched ? <>Asked directly, over the last {data.params.days} days: {searched}.</> : "No publisher answered just now."}{kept && <> From our archive, because their own search cannot answer this: {kept}.</>}</p><Link to="/tenders" search={{ ...search, live: undefined, page: undefined }} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary bg-card">Back to the archive</Link>
      </div>}
      <div className="mt-3"><TenderList items={data.items} empty={samOff ? <SamNotice /> : <>
        <p>No notices matched{live ? " at the publishers" : " in the archive"}.</p>
        {!live && <>
          <p className="mx-auto mt-2 max-w-md text-sm">The archive keeps only the newest notices of each publisher. Ask the publishers themselves to search all of theirs.</p>
          <p className="mt-4"><Link to="/tenders" search={{ ...search, live: true, page: undefined }} className="inline-flex min-h-11 items-center rounded-sm bg-accent px-5 text-sm font-semibold text-accent-foreground hover:bg-accent/90">Search the publishers directly</Link></p>
        </>}
        <p className="mt-3 flex flex-wrap justify-center gap-2">
          {search.days !== 90 && <Link to="/tenders" search={{ ...search, days: 90, page: undefined }} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary">Look back 90 days</Link>}
          {filtered && <Link to="/tenders" search={{ q: search.q }} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary">{search.q ? "Keep only the keywords" : "Clear all filters"}</Link>}
        </p>
      </>} /></div>
      <nav className="mt-6 flex justify-between text-sm" aria-label="Pagination">
        {page > 1 ? <Link to="/tenders" search={{ ...search, page: page - 1 > 1 ? page - 1 : undefined }} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary">← Previous</Link> : <span />}
        {(data.hasNext ?? (page < 1000 && data.items.length > 0)) && <Link to="/tenders" search={{ ...search, page: page + 1 }} className="inline-flex min-h-11 items-center rounded-sm border border-border px-4 text-sm hover:bg-secondary">Next page →</Link>}
      </nav>
      {!samOff && !live && data.items.length > 0 && <p className="mt-6 rounded-md border border-border bg-secondary/50 px-4 py-3 text-sm">The archive keeps the newest notices of each publisher, not all of them. <Link to="/tenders" search={{ ...search, live: true, page: undefined }} className="inline-block py-2.5 text-[oklch(0.5_0.16_40)] underline underline-offset-4">Search the publishers directly</Link> to see what else they have.</p>}
      {!samOff && <AlertForm key={`alert:${JSON.stringify(search)}`} query={data.params.cpv ? search : { ...search, cpv: undefined }} />}
    </div>
  );
}
