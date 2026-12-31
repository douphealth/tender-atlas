import { useState, type FormEvent } from "react";
import type { TenderSearch } from "./SearchForm";
import { Turnstile, TURNSTILE_SITE_KEY } from "./Turnstile";
import { failText } from "./format";
import { ALERTS_NOT_YET, DAILY_ALERTS_ON } from "@/lib/daily-alerts";
import { COUNTRIES } from "@/lib/procurement/catalog";
import { describeSearch } from "@/lib/procurement/describe";

/** `choose`: the form asks for keywords and a country itself, for a page that has no search above it. */
export function AlertForm({ query, choose }: { query: TenderSearch; choose?: boolean }) {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const subscribe = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget; // React empties event.currentTarget as soon as this function waits
    const data = new FormData(form);
    setBusy(true); setStatus("");
    try {
      const own = choose ? { q: String(data.get("q") ?? "").trim() || undefined, country: String(data.get("country") ?? "") || undefined } : {};
      const clean = Object.fromEntries(Object.entries({ ...query, ...own }).filter(([key, value]) => key !== "page" && key !== "live" && value !== undefined));
      const response = await fetch("/api/public/alerts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: data.get("email"), query: clean, turnstileToken: data.get("cf-turnstile-response"), website: data.get("website") }) });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Alert signup failed.");
      setStatus(DAILY_ALERTS_ON ? "Check your inbox to verify this alert. Nothing is sent until you confirm." : `Check your inbox to confirm this alert. ${ALERTS_NOT_YET}`);
      form.reset();
    } catch (error) { setStatus(failText(error, "Alert signup failed.")); }
    finally { setBusy(false); }
  };
  return (
    <form onSubmit={subscribe} className="mt-8 rounded-md border border-border bg-card p-5">
      <h2 className="text-xl font-semibold">{DAILY_ALERTS_ON ? "Get new matches by email" : "Email alert for new matches"}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{DAILY_ALERTS_ON ? "One email a day when there are new matches" : ALERTS_NOT_YET}{choose ? DAILY_ALERTS_ON && "." : <>{DAILY_ALERTS_ON ? " for: " : " This one is for: "}<strong className="font-medium text-foreground">{describeSearch(query)}</strong>.</>} You confirm the address first; no marketing list.</p>
      {choose && <div className="mt-4 grid gap-2 sm:grid-cols-2">
        <input name="q" maxLength={100} placeholder="Keywords, e.g. road maintenance" aria-label="Keywords for the alert" className="h-11 rounded-sm border border-input bg-background px-3" />
        <select name="country" aria-label="Country for the alert" className="h-11 rounded-sm border border-input bg-background px-3">
          <option value="">Any country</option>
          {COUNTRIES.filter((c) => c.iso3 !== "USA").map((c) => <option key={c.iso3} value={c.iso3}>{c.name}</option>)}
        </select>
      </div>}
      <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto]"><input required name="email" type="email" maxLength={254} placeholder="you@company.com" aria-label="Email for tender alerts" className="h-11 rounded-sm border border-input bg-background px-3" /><button disabled={busy || !TURNSTILE_SITE_KEY} className="h-11 rounded-sm bg-accent px-5 font-semibold text-accent-foreground disabled:opacity-50">{busy ? "Creating…" : "Create alert"}</button></div>
      <label className="hidden" aria-hidden>Website<input name="website" tabIndex={-1} autoComplete="off" /></label>
      <div className="mt-3"><Turnstile /></div>
      {!TURNSTILE_SITE_KEY && <p className="mt-2 text-xs text-muted-foreground">Email alerts activate once the owner configures Cloudflare Turnstile, the archive and email delivery. RSS is available now.</p>}
      {status && <p role="status" className="mt-3 text-sm">{status}</p>}
    </form>
  );
}
