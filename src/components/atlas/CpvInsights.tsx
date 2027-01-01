import { Link } from "@tanstack/react-router";
import { SOURCES, countryByIso3, cpvShortName, inSentence } from "@/lib/procurement/catalog";
import { countOf } from "@/lib/procurement/describe";
import { buyerSlug } from "@/lib/procurement/reconcile";
import { DAILY_ALERTS_ON } from "@/lib/daily-alerts";
import type { Notice } from "@/lib/procurement/sources";

/** Per-division summary. All figures but `total` are counted from the notices loaded for the page: the newest 50 at most. */
const eur = (n: number) => new Intl.NumberFormat("en", { style: "currency", currency: "EUR", notation: "compact", maximumFractionDigits: 1 }).format(n);

export function CpvInsights({ division, items, total: held }: { division: { code: string; name: string }; items: Notice[]; total: number | null }) {
  const dv = division.code.slice(0, 2);
  const now = Date.now();
  const open = items.filter((n) => n.status === "open" && n.deadlineAt && Date.parse(n.deadlineAt) + 86400000 > now);
  const short = inSentence(cpvShortName(division.code));
  const part = held != null && held > items.length;
  const valued = items.filter((n) => typeof n.valueEur === "number" && n.valueEur! > 0);
  const total = valued.reduce((s, n) => s + (n.valueEur as number), 0);
  const byCountry = new Map<string, { name: string; iso2?: string; n: number; open: number; value: number }>();
  for (const n of items) {
    // Most sources carry only an ISO3 code; resolve it before falling back to a free-text name.
    const c = countryByIso3(n.country);
    const k = c?.name ?? n.countryName ?? "Not stated";
    const e = byCountry.get(k) ?? { name: k, ...(c ? { iso2: c.iso2 } : {}), n: 0, open: 0, value: 0 };
    e.n++; if (open.includes(n)) e.open++; if (typeof n.valueEur === "number") e.value += n.valueEur; byCountry.set(k, e);
  }
  const countries = [...byCountry.values()].sort((a, b) => b.n - a.n);
  const named = countries.filter((c) => c.name !== "Not stated");
  const buyers = [...items.reduce((m, n) => (n.buyer ? m.set(n.buyer, (m.get(n.buyer) ?? 0) + 1) : m), new Map<string, number>())].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const srcs = [...new Set(items.map((n) => n.source))].map((k) => SOURCES[k]?.label ?? k);
  const top = named[0];
  const answer = items.length
    ? `TenderAtlas holds ${countOf(held ?? items.length, "notice")} published in the last 30 days under CPV ${division.code} (${division.name}). ${part ? `Among the newest ${items.length}` : "Among them"}, from ${srcs.join(", ")}, ${named.length ? `${named.length} ${named.length === 1 ? "country is" : "countries are"} represented${top ? `, led by ${top.name} with ${top.n}` : ""}; ` : ""}${open.length} ${open.length === 1 ? "is" : "are"} still open for bids${valued.length ? `, and ${valued.length} state a value, together about ${eur(total)} (indicative ECB conversion)` : ""}.`
    : `No CPV ${division.code} (${division.name}) notices were returned in the last 30 days from the sources we check. ${DAILY_ALERTS_ON ? "Set an alert" : "Follow the RSS feed of the search"} to hear when new ones appear.`;
  const faq = [
    { q: `What is CPV code ${division.code}?`, a: `CPV (Common Procurement Vocabulary) is the EU classification used to describe public contracts. Division ${dv} covers ${inSentence(division.name)}; any CPV code starting with ${dv} belongs to it.` },
    { q: `How many ${short} tenders does TenderAtlas hold?`, a: `${answer} The archive keeps the newest notices of each publisher, not all of them.` },
    { q: `Which countries published the newest CPV ${dv} tenders?`, a: named.length ? named.slice(0, 5).map((c) => `${c.name} (${c.n})`).join(", ") + `, counted from ${part ? `the newest ${items.length} notices` : "the notices of the last 30 days"}.` : `None in the last 30 days from the sources we check.` },
    { q: `Where do these tender notices come from?`, a: `Official publication platforms: ${(["ted", "fr", "gr", "uk"] as const).map((k) => `${SOURCES[k].label} (${SOURCES[k].name})`).join("; ")}. Always confirm the deadline and documents on the official notice before bidding.` },
    { q: `How do I get alerts for new CPV ${dv} tenders?`, a: DAILY_ALERTS_ON ? `Open the search for CPV ${dv} and create a free daily email alert below the results, or subscribe to its RSS feed.` : `Open the search for CPV ${dv} and subscribe to its RSS feed. You can also confirm an email alert there, but the daily emails have not started yet.` },
  ];
  const ld = JSON.stringify({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faq.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })) }).replace(/</g, "\\u003c");
  return (
    <>
      <section className="mt-8 rounded-xl border bg-card p-5"><h2 className="text-sm font-semibold uppercase tracking-wide text-accent">At a glance</h2><p className="mt-2 leading-relaxed">{answer}</p></section>
      {countries.length > 0 && (
        <section className="mt-12"><h2 className="text-2xl font-semibold">{division.name} tenders by country</h2>
          <p className="mt-2 text-sm text-muted-foreground">Counted from {part ? `the newest ${items.length} notices` : "the notices of the last 30 days"}.</p>
          <div className="mt-4 overflow-x-auto rounded-xl border"><table className="w-full text-sm"><thead><tr className="text-left text-muted-foreground"><th className="p-3">Country</th><th className="p-3">Notices</th><th className="p-3">Open</th><th className="p-3">Stated value (EUR)</th></tr></thead>
            <tbody>{countries.map((c) => <tr key={c.name} className="border-t"><td className="p-3 font-medium">{c.iso2 ? <Link to="/countries/$code/cpv/$cpv" params={{ code: c.iso2, cpv: division.code }} className="hover:text-accent">{c.name}</Link> : c.name}</td><td className="p-3">{c.n}</td><td className="p-3">{c.open}</td><td className="p-3">{c.value ? eur(c.value) : "—"}</td></tr>)}</tbody></table></div>
        </section>
      )}
      {buyers.length > 0 && (
        <section className="mt-12"><h2 className="text-2xl font-semibold">Most active buyers</h2>
          <ul className="mt-4 grid gap-2 text-sm sm:grid-cols-2">{buyers.map(([b, n]) => <li key={b} className="flex justify-between gap-3 rounded-lg border p-3"><Link to="/buyers/$slug" params={{ slug: buyerSlug(b) }} className="min-w-0 hover:text-accent">{b}</Link><span className="text-muted-foreground">{n}</span></li>)}</ul>
        </section>
      )}
      <section className="mt-12"><h2 className="text-2xl font-semibold">Frequently asked questions</h2>
        <div className="mt-4 divide-y rounded-xl border">{faq.map((x) => <div key={x.q} className="p-5"><h3 className="font-semibold">{x.q}</h3><p className="mt-2 leading-relaxed text-muted-foreground">{x.a}</p></div>)}</div>
        <p className="mt-4 text-sm"><Link to="/tenders" search={{ cpv: division.code }} className="inline-flex min-h-11 items-center text-accent hover:underline">{DAILY_ALERTS_ON ? `Set up a CPV ${dv} alert` : `Open the CPV ${dv} search and its RSS feed`} →</Link></p>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: ld }} />
      </section>
    </>
  );
}
