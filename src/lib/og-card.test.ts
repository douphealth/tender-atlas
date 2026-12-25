// @vitest-environment node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { withEdgeCache } from "./edge-cache";
import { breakLines, cardSvg, measurer, renderCard } from "./og-card";
import type { Notice } from "./procurement/sources";

// On Cloudflare the engine arrives compiled (Nitro packs it); here the same file is compiled by hand.
vi.mock("@resvg/resvg-wasm/index_bg.wasm?module", () => ({
  default: new WebAssembly.Module(readFileSync(createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm"))),
}));

const notice = (x: Partial<Notice> = {}) => ({
  id: "ted:1-2026", source: "ted", noticeId: "1-2026", title: "Construction of a sports hall", buyer: "Invented authority", country: "DEU", countryName: null,
  deadlineAt: "2027-01-14", value: 1250000, currency: "EUR", ...x,
}) as Notice;
const width = measurer(new Uint8Array(readFileSync("src/assets/atlas-sans.ttf")));
const texts = (svg: string) => [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) => m[1]!);

describe("share picture", () => {
  it("draws a 1200x630 PNG, also for Greek, Cyrillic and characters the font does not have", async () => {
    for (const title of ["Construction of a sports hall", "Προμήθεια εξοπλισμού", "Доставка на оборудване", "学校 \u{1F3D7}", ""]) {
      const png = Buffer.from(await renderCard(notice({ title })));
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
      expect(png.length).toBeGreaterThan(8000);
    }
  });

  it("survives markup, control characters and a title cut inside an emoji", async () => {
    const title = `<b>A & B</b>\u0000\u000b ${"x".repeat(204)}\u{1F3D7}`; // the 220th character is half an emoji
    expect(cardSvg(notice({ title }), width)).toMatch(/>&lt;b&gt;A &amp; B&lt;\/b&gt;<.*>x+</);
    expect(Buffer.from(await renderCard(notice({ title, buyer: "\ud83c" }))).subarray(1, 4).toString()).toBe("PNG");
  });

  it("keeps every line inside the card and the title inside its space", () => {
    for (const title of ["W".repeat(220), "MAINTENANCE, WINTER GRITTING AND ASSOCIATED WORKS ".repeat(5), "Donaudampfschifffahrts-".repeat(9)]) {
      const lines = breakLines(title.slice(0, 220), (line) => width(line, 34) <= 1072);
      expect(lines.every((line) => width(line, 34) <= 1072)).toBe(true);
      expect(lines.join("").replace(/\s/g, "")).toBe(title.slice(0, 220).replace(/\s/g, ""));
      expect(texts(cardSvg(notice({ title }), width)).length, "title lines plus the nine fixed texts").toBeLessThanOrEqual(5 + 9);
    }
    const buyer = texts(cardSvg(notice({ buyer: "Consortium of regional authorities ".repeat(9) }), width)).find((t) => t.startsWith("Consortium"))!;
    expect(buyer.endsWith("…")).toBe(true);
    expect(width(buyer, 22)).toBeLessThanOrEqual(1010);
  });

  it("says what is not disclosed instead of guessing", () => {
    expect(texts(cardSvg(notice({ buyer: null, country: null, deadlineAt: null, value: null, currency: null }), width)))
      .toEqual(expect.arrayContaining(["Buyer not disclosed", "Not disclosed", "Value not disclosed", "Location not disclosed"]));
  });

  it("never compiles WebAssembly from bytes, which Cloudflare refuses", () => {
    const code = ["src/lib/og-card.ts", "src/routes/og.tenders.$.tsx"].map((f) => readFileSync(f, "utf8").replace(/^\s*\/\/.*$/gm, "")).join("\n");
    expect(code).not.toMatch(/satori|\.wasm\?url|\.wasm\?inline/);
    expect(code).toContain("index_bg.wasm?module");
  });

  it("is kept at the edge, and an answer that is not a picture is not", async () => {
    const kept = new Map<string, Response>();
    vi.stubGlobal("caches", { default: { match: async (r: Request) => kept.get(r.url)?.clone(), put: async (r: Request, res: Response) => { kept.set(r.url, res.clone()); } } });
    let drawn = 0;
    const get = (path: string, answer: () => Response) => withEdgeCache(new Request(`https://tenderatlas.shop${path}`), undefined, { ttl: 60 }, async () => { drawn++; return answer(); });
    const png = () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } });
    const fallback = () => new Response(null, { status: 302, headers: { location: "/og-image.png" } });
    await get("/og/a.png", png);
    expect((await get("/og/a.png", png)).headers.get("x-edge-cache")).toBe("HIT");
    await get("/og/b.png", fallback);
    expect((await get("/og/b.png", png)).status).toBe(200);
    expect(drawn).toBe(3);
    vi.unstubAllGlobals();
  });
});
