import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { searchTenders } from "@/lib/procurement/api";
import { countryBySlug, CPV_DIVISIONS, SOURCES } from "@/lib/procurement/catalog";
import { countOf } from "@/lib/procurement/describe";
import { buyerSlug } from "@/lib/procurement/reconcile";
import { MoreNotices, SamNotice, SourceHealth, TenderList } from "@/components/atlas/TenderList";
import { pageHead } from "@/lib/seo";

export const Route = createFileRoute("/countries/$code/tenders")({
  loader: async ({ params }) => {
    const c = countryBySlug(params.code);
    if (!c || c.iso2 !== params.code) throw notFound();
    const result = await searchTenders({ data: { country: c.iso3, days: 30, only: c.sources } });
    return { country: c, result };
  },
  head: ({ loaderData, params }) => loaderData
    ? pageHead({
        title: `Public tenders in ${loaderData.country.name}`,
        description: `Public procurement notices in ${loaderData.country.name} published in the last 30 days, with buyers, values and deadlines, from ${loaderData.country.sources.map((s) => SOURCES[s].label).join(", ")}.`,
        path: `/countries/${loaderData.country.iso2}/tenders`,
        noindex: loaderData.result.items.length < 5,
      })
    : pageHead({ title: "Country not covered", description: "This country has no TenderAtlas directory page.", path: `/countries/${params.code}/tenders`, noindex: true }),
  component: CountryPage,
});

function CountryPage() {
  const { country, result } = Route.useLoaderData();
  const open = result.items.filter((n) => n.status === "open");
  const buyers = new Map<string, number>();
  for (const n of result.items) if (n.buyer) buyers.set(n.buyer, (buyers.get(n.buyer) ?? 0) + 1);
  const top = [...buyers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const names = country.sources.map((s) => SOURCES[s].label).join(" and ");
  const samOff = result.health.sam?.status === "not-configured";
  const total = result.storage === "database" && result.total != null ? result.total : null;
  return (
    <div className="mx-auto max-w-6xl px-4 py-10">
      <nav className="text-sm text-muted-foreground"><Link to="/countries" className="hover:text-accent">Countries</Link> / {country.name}</nav>
      <h1 className="mt-2 text-4xl font-semibold">Public tenders in {country.name}</h1>
      <p className="mt-3 max-w-2xl text-muted-foreground">
        {samOff ? <SamNotice /> : total != null && total > result.items.length
          ? <>TenderAtlas holds {total.toLocaleString("en-GB")} notices from {names} published in the last 30 days. The newest {result.items.length} are shown here; {open.length} of them {open.length === 1 ? "is" : "are"} still open for bids.</>
          : <>{countOf(result.items.length, "notice")} published in the last 30 days {result.items.length === 1 ? "was" : "were"} returned by {names}; {open.length} still {open.length === 1 ? "lists" : "list"} a future deadline.</>}
      </p>
      <div className="mt-8 grid gap-8 lg:grid-cols-[1fr_18rem]">
        <div className="min-w-0 space-y-3"><TenderList items={result.items} {...(samOff ? { empty: "No notices from the United States yet." } : {})} />{!samOff && <MoreNotices result={result} search={{ country: country.iso3 }} />}<SourceHealth result={result} /></div>
        {top.length > 0 && (
          <aside className="min-w-0 rounded-md border border-border bg-card p-5">
            <h2 className="text-lg font-semibold">Most active buyers</h2>
            <ol className="mt-3 space-y-2 text-sm">{top.map(([b, c]) => <li key={b} className="flex justify-between gap-2"><Link to="/buyers/$slug" params={{ slug: buyerSlug(b) }} className="truncate hover:text-accent">{b}</Link><span className="font-mono text-muted-foreground">{c}</span></li>)}</ol>
            <p className="mt-3 text-xs text-muted-foreground">Counted from the notices on this page only.</p>
          </aside>
        )}
      </div>
      {country.sources.some((s) => SOURCES[s].supportsCpv) && <section className="mt-12"><h2 className="text-2xl font-semibold">Browse {country.name} by sector</h2><ul className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{CPV_DIVISIONS.map((d) => <li key={d.code}><Link to="/countries/$code/cpv/$cpv" params={{ code: country.iso2, cpv: d.code }} className="block rounded-sm border border-border bg-card p-3 text-sm hover:bg-secondary"><span className="mr-2 font-mono text-xs text-accent">{d.code.slice(0, 2)}</span>{d.name}</Link></li>)}</ul></section>}
    </div>
  );
}
