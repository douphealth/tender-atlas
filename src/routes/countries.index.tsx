import { createFileRoute, Link } from "@tanstack/react-router";
import { COUNTRIES, SOURCES } from "@/lib/procurement/catalog";
import { samConnected } from "@/lib/procurement/api";
import { pageHead } from "@/lib/seo";

export const Route = createFileRoute("/countries/")({
  loader: () => samConnected(),
  head: () => pageHead({ title: "Public tenders by country", description: "Browse official public procurement notices of 31 European countries by country and sector, with buyers, values and deadlines.", path: "/countries" }),
  component: Countries,
});

function Countries() {
  const sam = Route.useLoaderData();
  return (
    <div className="mx-auto max-w-6xl px-4 py-10">
      <p className="eyebrow">Directory</p>
      <h1 className="mt-1 text-4xl font-semibold">Tenders by country</h1>
      <ul className="mt-8 grid gap-px overflow-hidden rounded-md border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
        {COUNTRIES.map((c) => (
          <li key={c.iso2} className="bg-card">
            <Link to="/countries/$code/tenders" params={{ code: c.iso2 }} className="block p-4 hover:bg-secondary">
              <span className="font-medium">{c.name}</span>
              <span className="mt-0.5 block font-mono text-[11px] text-muted-foreground">{c.sources.map((s) => SOURCES[s].label).join(" · ")}{c.sources.includes("sam") && !sam ? " · not connected yet" : ""}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
