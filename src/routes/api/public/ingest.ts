import { createFileRoute } from "@tanstack/react-router";
import { cfBinding } from "@/lib/cf-env";
import { ingestIncremental, type AtlasEnv } from "@/lib/procurement/store";
import { refreshStored, sendDailyAlerts } from "@/lib/scheduled";

export const Route = createFileRoute("/api/public/ingest")({
  server: { handlers: { POST: async ({ request }) => {
    const secret = process.env["CRON_SECRET"];
    if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
    const env: AtlasEnv = { DB: cfBinding("DB") as unknown as AtlasEnv["DB"], SAM_GOV_API_KEY: process.env["SAM_GOV_API_KEY"] };
    try {
      const report = await ingestIncremental(env);
      // New notices change the sitemap and the listing pages: rebuild the stored copies now, so page views only read them.
      const refreshed = await refreshStored(env);
      // Last, and never a reason to report the ingest as failed: the workflow would run all of it again.
      const alerts = await sendDailyAlerts(env).catch((error) => { console.error("Daily alerts failed", error); return { error: "Daily alerts failed" }; });
      return Response.json({ ...report, ...refreshed, alerts }, { headers: { "Cache-Control": "no-store" } });
    }
    catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Ingestion failed" }, { status: 503 }); }
  } } },
});
