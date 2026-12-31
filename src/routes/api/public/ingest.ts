import { createFileRoute } from "@tanstack/react-router";
import { cfBinding } from "@/lib/cf-env";
import { ingestIncremental, type AtlasEnv } from "@/lib/procurement/store";
import { refreshStored, sendDailyAlerts } from "@/lib/scheduled";

export const Route = createFileRoute("/api/public/ingest")({
  server: { handlers: { POST: async ({ request }) => {
    const secret = process.env["CRON_SECRET"];
    if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
    // A request of its own for each part of the daily emails: the ingest alone nearly uses up what one request may do.
    if (new URL(request.url).searchParams.get("only") === "alerts") {
      try { return Response.json({ alerts: await sendDailyAlerts({}) }, { headers: { "Cache-Control": "no-store" } }); }
      catch (error) { console.error("Daily alerts failed", error); return Response.json({ error: "Daily alerts failed" }, { status: 503 }); }
    }
    const env: AtlasEnv = { DB: cfBinding("DB") as unknown as AtlasEnv["DB"], SAM_GOV_API_KEY: process.env["SAM_GOV_API_KEY"] };
    try {
      const report = await ingestIncremental(env);
      // New notices change the sitemap and the listing pages: rebuild the stored copies now, so page views only read them.
      const refreshed = await refreshStored(env);
      return Response.json({ ...report, ...refreshed }, { headers: { "Cache-Control": "no-store" } });
    }
    catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Ingestion failed" }, { status: 503 }); }
  } } },
});
