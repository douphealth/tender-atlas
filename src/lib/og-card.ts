// Draws the 1200x630 share picture of one tender. Loaded on demand by routes/og.tenders.$.tsx, never by the pages.
//
// Cloudflare refuses to compile WebAssembly from bytes at run time ("Wasm code generation disallowed by embedder").
// - The picture engine therefore ships with the Worker as a compiled module: `?module`, never `?url` (that file is not
//   published, and its bytes could not be compiled anyway).
// - satori cannot be used here: it starts HarfBuzz from embedded bytes on every call, in its "standalone" build too
//   (0.63.2). The card has one fixed layout, so it is written as SVG below and resvg sets the text itself.
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm?module";
import fontData from "@/assets/atlas-sans.ttf?inline";
import type { Notice } from "@/lib/procurement/sources";
import { SOURCES, countryByIso3 } from "@/lib/procurement/catalog";
import { fmtDate, fmtMoney } from "@/components/atlas/format";

const COLOR = { background: "#f5f3ed", ink: "#17263e", muted: "#596579", accent: "#b64b2a", paper: "#fffdf8", line: "#d9d5ca" };
const LEFT = 64, RIGHT = 1136;
/** The family name inside atlas-sans.ttf, and its ascent and descent per unit of font size. */
const FAMILY = "IBM Plex Sans", ASCENT = 1.025, DESCENT = 0.275;

/** Heavier text without a bold font: the outline the first design used (Chrome's rule for imitated bold). */
const bold = (size: number) => ` stroke="${COLOR.ink}" stroke-width="${(size * (size >= 36 ? 1 / 32 : 1 / 24 - (size - 9) / 27 / 96)).toFixed(3)}"`;

type Measure = (text: string, size: number, spacing?: number) => number;

/** Text widths from the font's own tables (cmap format 4, hmtx), to break the title into lines. */
export function measurer(font: Uint8Array): Measure {
  const v = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const table = (tag: string) => {
    for (let i = 0; i < v.getUint16(4); i++) {
      const at = 12 + 16 * i;
      if (String.fromCharCode(...font.subarray(at, at + 4)) === tag) return v.getUint32(at + 8);
    }
    throw new Error(`Font table ${tag} is missing`);
  };
  const cmap = table("cmap"), hmtx = table("hmtx"), last = v.getUint16(table("hhea") + 34) - 1, em = v.getUint16(table("head") + 18);
  let map = 0;
  for (let i = 0; i < v.getUint16(cmap + 2); i++) {
    const at = cmap + v.getUint32(cmap + 8 + 8 * i);
    if (v.getUint16(at) === 4) map = at;
  }
  if (!map) throw new Error("Font has no format 4 character map");
  const segments = v.getUint16(map + 6) / 2, ends = map + 14, starts = ends + 2 * segments + 2, deltas = starts + 2 * segments, offsets = deltas + 2 * segments;
  const glyph = (code: number) => {
    for (let i = 0; i < segments; i++) {
      if (code > v.getUint16(ends + 2 * i)) continue;
      const start = v.getUint16(starts + 2 * i), delta = v.getUint16(deltas + 2 * i), offset = v.getUint16(offsets + 2 * i);
      if (code < start) return 0;
      const id = offset ? v.getUint16(offsets + 2 * i + offset + 2 * (code - start)) : code;
      return id && (id + delta) & 0xffff;
    }
    return 0;
  };
  const known = new Map<string, number>();
  const advance = (char: string) => {
    let width = known.get(char);
    if (width === undefined) known.set(char, width = v.getUint16(hmtx + 4 * Math.min(glyph(char.codePointAt(0)!), last)) / em);
    return width;
  };
  return (text, size, spacing = 0) => { let sum = 0; for (const char of text) sum += advance(char) * size + spacing; return sum; };
}

/** Greedy line breaks at spaces and after hyphens; a word longer than a line is cut. */
export function breakLines(text: string, fits: (line: string) => boolean): string[] {
  const lines: string[] = [];
  let line = "";
  for (const part of text.split(/(?<=[\s\-–—/])/u)) {
    if (fits((line + part).trimEnd())) { line += part; continue; }
    if (line.trim()) lines.push(line.trimEnd());
    line = "";
    for (const char of part) { if (!fits(line + char)) { lines.push(line); line = ""; } line += char; }
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines;
}

// Publishers' text may hold characters that XML forbids, and a cut can leave half an emoji: both would spoil the SVG.
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, " ").replace(/\s+/g, " ").trim();
const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function cardSvg(notice: Notice, width: Measure): string {
  const out: string[] = [];
  /** One line of text whose line box starts at `top`. */
  const text = (x: number, top: number, size: number, fill: string, value: string, more = "") =>
    out.push(`<text x="${x}" y="${(top + ASCENT * size).toFixed(2)}" font-size="${size}" fill="${fill}"${more}>${xml(value)}</text>`);

  text(LEFT, 61, 25, COLOR.ink, "TenderAtlas", ` letter-spacing="1"${bold(25)}`);
  const label = SOURCES[notice.source].label, badge = Math.ceil(width(label, 17)) + 32;
  out.push(`<rect x="${RIGHT - badge}" y="56" width="${badge}" height="42" fill="${COLOR.ink}"/>`);
  text(RIGHT - badge + 16, 66, 17, COLOR.paper, label);

  // The title block floats halfway between the header and the footer, whatever the number of lines.
  const size = notice.title.length > 130 ? 34 : 42, leading = 1.15 * size;
  const lines = breakLines(clean(notice.title.slice(0, 220)), (line) => width(line, size) <= RIGHT - LEFT).slice(0, Math.floor(205 / leading));
  const titleHeight = Math.floor(lines.length * leading), top = Math.round(118 + (281 - titleHeight) / 2);
  text(LEFT, top, 17, COLOR.accent, "OFFICIAL PUBLIC TENDER", ' letter-spacing="3"');
  lines.forEach((line, i) => text(LEFT, top + 40 + i * leading + (leading - (ASCENT + DESCENT) * size) / 2, size, COLOR.ink, line, bold(size)));
  let buyer = clean(notice.buyer ?? "") || "Buyer not disclosed";
  if (width(buyer, 22) > 1010) {
    while (width(`${buyer}…`, 22) > 1010) buyer = [...buyer].slice(0, -1).join("");
    buyer = `${buyer.trimEnd()}…`;
  }
  text(LEFT, top + 40 + titleHeight + 22, 22, COLOR.muted, buyer);

  out.push(`<rect x="${LEFT}" y="490" width="${RIGHT - LEFT}" height="2" fill="${COLOR.line}"/>`);
  const deadline = notice.deadlineAt ? fmtDate(notice.deadlineAt) : "Not disclosed";
  const value = (notice.value == null ? null : fmtMoney(notice.value, notice.currency)) ?? "Value not disclosed";
  const second = LEFT + 36 + Math.ceil(Math.max(width("DEADLINE", 14, 2), width(deadline, 25)));
  for (const [x, name, fact] of [[LEFT, "DEADLINE", deadline], [second, "ESTIMATED VALUE", value]] as const) {
    text(x, 516, 14, COLOR.muted, name, ' letter-spacing="2"');
    text(x, 541, 25, COLOR.ink, fact);
  }
  text(RIGHT, 551, 18, COLOR.muted, clean(countryByIso3(notice.country)?.name ?? notice.countryName ?? notice.country ?? "Location not disclosed"), ' text-anchor="end"');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" font-family="${FAMILY}"><rect width="1200" height="630" fill="${COLOR.background}"/>${out.join("")}</svg>`;
}

let engine: Promise<{ font: Uint8Array; width: Measure }> | undefined;
async function start() {
  await initWasm(resvgWasm);
  const font = Uint8Array.from(atob(fontData.slice(fontData.indexOf(",") + 1)), (char) => char.charCodeAt(0));
  return { font, width: measurer(font) };
}

export async function renderCard(notice: Notice): Promise<ArrayBuffer> {
  const { font, width } = await (engine ??= start());
  const drawing = new Resvg(cardSvg(notice, width), { font: { fontBuffers: [font], defaultFontFamily: FAMILY } });
  try {
    const image = drawing.render();
    try { return image.asPng().slice().buffer as ArrayBuffer; } finally { image.free(); }
  } finally { drawing.free(); }
}
