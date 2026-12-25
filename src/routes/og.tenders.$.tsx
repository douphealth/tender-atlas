import { createFileRoute } from "@tanstack/react-router";
import { cfBinding } from "@/lib/cf-env";
import { fetchNotice } from "@/lib/procurement/sources";
import { storedNotice, type AtlasEnv } from "@/lib/procurement/store";

export const Route = createFileRoute("/og/tenders/$")({
  server: { handlers: { GET: async ({ params, request }) => {
    const segments = (params._splat ?? "").split("/");
    const source = segments.shift() ?? "";
    const filename = segments.join("/");
    const id = filename.endsWith(".png") ? filename.slice(0, -4) : "";
    if (!source || !id) return new Response("Not found", { status: 404 });
    const env: AtlasEnv = { DB: cfBinding("DB") as unknown as AtlasEnv["DB"], SAM_GOV_API_KEY: process.env["SAM_GOV_API_KEY"] };
    const notice = await fetchNotice(source, id, env) ?? await storedNotice(source, id, env.DB);
    if (!notice) {
      console.warn("Social card notice not found", { source, id });
      return new Response("Not found", { status: 404 });
    }
    try {
      // Loaded here, not at the top: a drawing engine that cannot start must cost this picture only, never a page.
      const { renderCard } = await import("@/lib/og-card");
      return new Response(await renderCard(notice), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" } });
    } catch (error) {
      console.error("Social card rendering failed", error);
      // The site's own picture instead of an error, so a shared link still shows an image. Kept for minutes only.
      return new Response(null, { status: 302, headers: { Location: new URL("/og-image.png", request.url).href, "Cache-Control": "public, max-age=300", "X-Social-Card": "fallback" } });
    }
  } } },
});
