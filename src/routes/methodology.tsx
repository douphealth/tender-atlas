import { createFileRoute, Link } from "@tanstack/react-router";
import { fmtDate } from "@/components/atlas/format";
import { getTotals, samConnected } from "@/lib/procurement/api";
import { DAILY_ALERTS_ON } from "@/lib/daily-alerts";
import { SOURCES, SOURCE_KEYS } from "@/lib/procurement/catalog";
import { pageHead } from "@/lib/seo";

export const Route = createFileRoute("/methodology")({
  head: () => pageHead({ title: "Methodology & data sources", description: "How TenderAtlas reads official procurement APIs, what each source covers, and what we never infer.", path: "/methodology" }),
  loader: async () => ({ sources: (await getTotals().catch(() => null))?.sources ?? null, sam: await samConnected().catch(() => false) }),
  component: Methodology,
});

function Methodology() {
  const { sources, sam } = Route.useLoaderData();
  return (
    <article className="mx-auto max-w-3xl px-4 py-10 leading-relaxed">
      <p className="eyebrow">Methodology</p>
      <h1 className="mt-1 text-4xl font-semibold">How TenderAtlas reads tenders</h1>
      <p className="mt-5">Every notice comes from the publisher's official API. Every six hours TenderAtlas reads the newest notices of each publisher and keeps their official fields in its own archive, which answers the search and the country, category and buyer pages. A notice page asks the publisher again first. We do not generate summaries or eligibility judgements.</p>
      <h2 className="mt-10 text-2xl font-semibold">How complete is the archive?</h2>
      <p className="mt-4">It is a part, not the whole. Each run reads up to 150 of the newest notices per publisher (120 from BOAMP, 100 from Find a Tender), and large registers publish many more in a day. On 31 December 2026, TED listed 36,479 calls for competition for the previous 30 days and the archive held 3,529 of them.</p>
      <p className="mt-3">For a complete answer, choose <strong>Search the publishers directly</strong> on the <Link to="/tenders" className="text-accent underline">search page</Link>. TED, BOAMP and KIMDIS then search all their notices of the chosen days for your keywords. By CPV category only TED can search completely: BOAMP has no CPV field to search, and KIMDIS finds only the exact code. {DAILY_ALERTS_ON ? "Email alerts ask TED and KIMDIS directly as well, as far as the number of alerts allows." : "Daily email alerts have not started yet."}</p>
      <h2 className="mt-10 text-2xl font-semibold">Sources</h2>
      <ul className="mt-4 space-y-3">
        {SOURCE_KEYS.map((k) => <li key={k}><strong>{SOURCES[k].label}</strong> — {SOURCES[k].name}, {SOURCES[k].region}. {k === "sam" && !sam ? "Not connected yet, so US notices are missing. " : sources?.[k] ? `In the archive: ${sources[k].count.toLocaleString("en-GB")} notices of the last 30 days, the newest from ${fmtDate(sources[k].newest)}. ` : ""}<a className="text-accent underline" href={SOURCES[k].docs} target="_blank" rel="noopener noreferrer">API documentation</a></li>)}
      </ul>
      <h2 className="mt-10 text-2xl font-semibold">Rules we follow</h2>
      <ul className="mt-4 list-disc space-y-2 pl-5">
        <li>A field missing from the official record is shown as “not disclosed”, never estimated.</li>
        <li>Deadlines are shown as dates; the exact time and time zone must be confirmed in the official notice.</li>
        <li>Where a notice has several lots, the earliest disclosed deadline is shown and labelled.</li>
        <li>CPV searches match the code's family (e.g. 72000000 covers all IT services). World Bank and SAM.gov do not use CPV and are excluded from CPV searches.</li>
        <li>UK Find a Tender offers other sites no search, only its latest releases. UK results always come from our archive of them, and many are awards, not open calls.</li>
        <li>Names of TED procedures and notice types follow the code lists of the <a className="text-accent underline" href="https://docs.ted.europa.eu/eforms/latest/reference/code-lists/" target="_blank" rel="noopener noreferrer">Publications Office of the EU</a>.</li>
        <li>Pages for individual notices, countries and categories are only offered to search engines when they carry enough verified content.</li>
        <li>Cross-register duplicates are merged only when buyer, title, country and deadline match exactly after normalisation; both official records remain linked.</li>
        <li>Euro conversions are indicative calculations from the European Central Bank reference rate, never publisher-supplied values.</li>
      </ul>
      <h2 className="mt-10 text-2xl font-semibold">Limitations</h2>
      <p className="mt-4">Coverage is bounded by what each publisher's API returns at the time of the request. Results are not a complete archive of all public tenders. Always verify in the original notice before preparing a bid.</p>
    </article>
  );
}
