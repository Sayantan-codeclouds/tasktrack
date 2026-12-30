import path from "node:path";
import PDFDocument from "pdfkit";

// Building blocks for TaskTrack's A4 PDFs (EOD / EOW for HR, team reports): one look everywhere.
// Noto Sans draws Latin, Greek, Cyrillic and currency signs (₹); each Indian script has its own Noto font. pdfkit can't
// switch fonts within a text, so write() below lays text out word by word and picks the font for each stretch.

const INK = "#1f2430";
const MUTED = "#6b7280";
const LINE = "#e5e7eb";
const ACCENT = "#4f46e5";
const SOFT = "#f4f5fb";
const M = 48; // page margin

const FONT_DIR = path.join(process.cwd(), "assets", "fonts");
const SCRIPTS: { font: string; range: string }[] = [
  { font: "Devanagari", range: "\\u0900-\\u097F\\uA8E0-\\uA8FF" },
  { font: "Bengali", range: "\\u0980-\\u09FF" },
  { font: "Gurmukhi", range: "\\u0A00-\\u0A7F" },
  { font: "Gujarati", range: "\\u0A80-\\u0AFF" },
  { font: "Oriya", range: "\\u0B00-\\u0B7F" },
  { font: "Tamil", range: "\\u0B80-\\u0BFF" },
  { font: "Telugu", range: "\\u0C00-\\u0C7F" },
  { font: "Kannada", range: "\\u0C80-\\u0CFF" },
  { font: "Malayalam", range: "\\u0D00-\\u0D7F" },
];
const BASE = "\\x20-\\x7E\\u00A0-\\u0377\\u037A-\\u037F\\u0384-\\u03E1\\u03F0-\\u052F\\u1E00-\\u1EFF\\u2010-\\u2027\\u2030-\\u205E\\u20A0-\\u20C0\\u2100-\\u214F";
/** What no font here can draw: emoji, Chinese, Arabic… (Joiners U+200C/D shape Indian letters, so they stay.) */
const UNDRAWABLE = new RegExp(`[^\\n\\t\\u200C\\u200D${BASE}${SCRIPTS.map((s) => s.range).join("")}]`, "gu");
/** Splits text into stretches of one script. Danda (।) and joiners belong to whichever script they follow. */
const STRETCHES = new RegExp(`${SCRIPTS.map((s) => `([${s.range}][${s.range}\\u0964\\u0965\\u200C\\u200D]*)`).join("|")}|.`, "gsu");

/** Text our fonts can draw. */
export function safe(s: string) {
  return s
    .normalize("NFC")
    .replace(/→/g, "->")
    .replace(/\r\n?/g, "\n")
    .replace(UNDRAWABLE, "")
    .trim();
}

function stretches(text: string, bold: boolean) {
  const out: { text: string; font: string }[] = [];
  for (const m of text.matchAll(STRETCHES)) {
    const script = m.slice(1).findIndex((g) => g !== undefined);
    const font = script < 0 ? (bold ? "NotoSans-Bold" : "NotoSans-Regular") : `NotoSans${SCRIPTS[script].font}-Regular`;
    const last = out[out.length - 1];
    if (last?.font === font) last.text += m[0];
    else out.push({ text: m[0], font });
  }
  return out;
}

const letters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface Col {
  label: string;
  /** Share of the content width. */
  w: number;
  align?: "left" | "right" | "center";
}

/** Starts a PDF with the title block; draw with the returned helpers, then `finish()`. */
export function startPdf(opts: { title: string; subtitle: string; author: string }) {
  const doc = new PDFDocument({
    size: "A4",
    margin: M,
    bufferPages: true,
    font: path.join(FONT_DIR, "NotoSans-Regular.ttf"),
    info: { Title: opts.title, Author: opts.author, Creator: "TaskTrack" },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const width = doc.page.width - M * 2;
  const bottom = () => doc.page.height - M - 18; // leave room for the footer
  const ensure = (h: number) => {
    if (doc.y + h > bottom()) doc.addPage();
  };

  // ---------- text ----------
  const loaded = new Set<string>();
  const setFont = (font: string) => {
    if (loaded.has(font)) return doc.font(font);
    doc.registerFont(font, path.join(FONT_DIR, `${font}.ttf`));
    loaded.add(font);
    return doc.font(font);
  };
  interface Style {
    size: number;
    bold?: boolean;
    color?: string;
    align?: Col["align"];
    /** Cut to one line, ending in "…". */
    oneLine?: boolean;
  }
  const lineHeight = (size: number) => size * 1.42;
  /**
   * The font library (fontkit) crashes placing some vowel signs, e.g. in Punjabi. Those words are drawn without the
   * fine placement, and one it can't draw at all is left out: a report always comes out.
   */
  const shaping = new Map<string, { features?: object } | null>();
  function optionsFor(font: string, text: string) {
    const key = `${font}|${text}`;
    let found = shaping.get(key);
    if (found === undefined) {
      found = null;
      for (const o of [{}, { features: { mark: false, mkmk: false, abvm: false, blwm: false, dist: false, kern: false } }]) {
        try {
          setFont(font).widthOfString(text, o as PDFKit.Mixins.TextOptions);
          found = o;
          break;
        } catch {
          // try the simpler way
        }
      }
      shaping.set(key, found);
    }
    return found as PDFKit.Mixins.TextOptions | null;
  }
  const runWidth = (r: { text: string; font: string }, size: number) => {
    const o = optionsFor(r.font, r.text);
    return o ? setFont(r.font).fontSize(size).widthOfString(r.text, o) : 0;
  };
  const widthOf = (text: string, st: Style) => stretches(text, !!st.bold).reduce((w, r) => w + runWidth(r, st.size), 0);

  /** Break text into lines that fit `w`. A word too long for a line (a URL) is broken between letters. */
  function wrap(text: string, w: number, st: Style): string[] {
    const lines: string[] = [];
    for (const para of text.split("\n")) {
      let line = "";
      let used = 0;
      for (const token of para.split(/(?<=[ \t])/)) {
        const tw = widthOf(token.trimEnd(), st);
        if (line && used + tw > w) {
          lines.push(line.trimEnd());
          line = "";
          used = 0;
        }
        if (tw <= w) {
          line += token;
          used += widthOf(token, st);
          continue;
        }
        for (const { segment } of letters.segment(token)) {
          const sw = widthOf(segment, st);
          if (line && used + sw > w) {
            lines.push(line);
            line = "";
            used = 0;
          }
          line += segment;
          used += sw;
        }
      }
      lines.push(line.trimEnd());
    }
    if (!st.oneLine || lines.length <= 1) return lines;
    let first = lines[0];
    while (first && widthOf(`${first}…`, st) > w) first = [...letters.segment(first)].slice(0, -1).map((x) => x.segment).join("");
    return [`${first}…`];
  }

  function drawLine(line: string, x: number, y: number, w: number, st: Style) {
    let at = x + (st.align === "right" ? w - widthOf(line, st) : st.align === "center" ? (w - widthOf(line, st)) / 2 : 0);
    for (const r of stretches(line, !!st.bold)) {
      const o = optionsFor(r.font, r.text);
      if (!o) continue;
      setFont(r.font).fontSize(st.size).fillColor(st.color ?? INK);
      // One baseline for every font on the line.
      doc.text(r.text, at, y + st.size * 1.07, { ...o, lineBreak: false, baseline: "alphabetic" });
      at += runWidth(r, st.size);
    }
  }

  /** Draw text in a box of width `w`, and return its height. */
  function write(text: string, x: number, y: number, w: number, st: Style) {
    const lines = wrap(text, w, st);
    lines.forEach((l, i) => drawLine(l, x, y + i * lineHeight(st.size), w, st));
    return lines.length * lineHeight(st.size);
  }

  doc.rect(0, 0, doc.page.width, 6).fill(ACCENT);
  let top = M + write(safe(opts.title), M, M, width, { size: 20, bold: true });
  top += write(safe(opts.subtitle), M, top, width, { size: 11, color: MUTED });
  doc.y = top + 10;

  function heading(text: string) {
    doc.y += 14;
    ensure(48);
    const y = doc.y + write(safe(text), M, doc.y, width, { size: 12, bold: true }) + 2;
    doc.moveTo(M, y).lineTo(M + 28, y).lineWidth(2).strokeColor(ACCENT).stroke();
    doc.y = y + 8;
  }

  function paragraph(text: string, empty = "") {
    const body = safe(text);
    const st: Style = { size: 10.5, color: body ? INK : MUTED };
    for (const para of (body || empty).split(/\n{2,}/)) {
      if (!para) continue;
      const lines = wrap(para, width, st);
      const h = lineHeight(st.size);
      // Long text flows onto the next page; just don't leave its first line alone at the very bottom.
      ensure(Math.min(lines.length, 2) * h);
      for (const l of lines) {
        ensure(h);
        const y = doc.y;
        drawLine(l, M, y, width, st);
        doc.y = y + h;
      }
      doc.y += 5;
    }
  }

  /** Label / value pairs, two per row. */
  function infoGrid(items: [string, string][]) {
    const colW = width / 2;
    let y = doc.y;
    items.forEach(([k, v], i) => {
      const x = M + (i % 2) * colW;
      if (i % 2 === 0 && i) y += 30;
      write(k.toUpperCase(), x, y, colW - 12, { size: 8, color: MUTED, oneLine: true });
      write(safe(v), x, y + 11, colW - 12, { size: 10.5, bold: true, oneLine: true });
    });
    doc.y = y + 30;
    doc.x = M;
  }

  /** A row of number tiles. */
  function stats(items: [string, string][]) {
    doc.y += 5;
    ensure(56);
    const gap = 8;
    const w = (width - gap * (items.length - 1)) / items.length;
    const y = doc.y;
    items.forEach(([k, v], i) => {
      const x = M + i * (w + gap);
      doc.roundedRect(x, y, w, 48, 6).fill(SOFT);
      write(k.toUpperCase(), x + 10, y + 8, w - 20, { size: 8, color: MUTED, oneLine: true });
      write(safe(v), x + 10, y + 21, w - 20, { size: 14, bold: true, oneLine: true });
    });
    doc.y = y + 48;
    doc.x = M;
  }

  /** A table whose header repeats on every page it runs onto. */
  function table(cols: Col[], rows: string[][]) {
    const xs: number[] = [];
    let x = M;
    for (const c of cols) {
      xs.push(x);
      x += c.w * width;
    }
    const pad = 5;
    const header = () => {
      const y = doc.y;
      doc.rect(M, y, width, 20).fill(SOFT);
      cols.forEach((c, i) => write(c.label.toUpperCase(), xs[i] + pad, y + 4.5, c.w * width - pad * 2, { size: 8, bold: true, color: MUTED, align: c.align, oneLine: true }));
      doc.y = y + 20;
    };
    ensure(44);
    header();
    const h1 = lineHeight(9.5);
    for (const row of rows) {
      const cells = row.map((v, i) => wrap(safe(v ?? ""), cols[i].w * width - pad * 2, { size: 9.5 }));
      const most = Math.max(1, ...cells.map((c) => c.length));
      // A row taller than what's left moves to the next page; one taller than a whole page is split across pages.
      const whole = most * h1 + pad * 2;
      const rowTop = () => {
        doc.addPage();
        header();
      };
      if (doc.y + whole > bottom() && doc.y > M + 40) rowTop();
      for (let from = 0; from < most; ) {
        const room = Math.max(1, Math.floor((bottom() - doc.y - pad * 2) / h1));
        const y = doc.y;
        const part = cells.map((c) => c.slice(from, from + room));
        const h = Math.max(1, ...part.map((c) => c.length)) * h1 + pad * 2;
        part.forEach((lines, i) =>
          lines.forEach((l, n) => drawLine(l, xs[i] + pad, y + pad + n * h1, cols[i].w * width - pad * 2, { size: 9.5, color: i === 0 ? MUTED : INK, align: cols[i].align })),
        );
        doc.moveTo(M, y + h).lineTo(M + width, y + h).lineWidth(0.5).strokeColor(LINE).stroke();
        doc.y = y + h;
        from += room;
        if (from < most) rowTop();
      }
    }
    doc.x = M;
  }

  /** Footer with page numbers on every page, then the finished file. */
  function finish(footer: string, timeZone: string) {
    const generated = new Intl.DateTimeFormat("en-GB", { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date());
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const y = doc.page.height - M + 10;
      doc.page.margins.bottom = 0; // writing in the margin mustn't start a new page
      doc.moveTo(M, y - 6).lineTo(doc.page.width - M, y - 6).lineWidth(0.5).strokeColor(LINE).stroke();
      write(safe(`${footer} · Generated by TaskTrack on ${generated} (${timeZone})`), M, y, width - 70, { size: 8, color: MUTED, oneLine: true });
      write(`Page ${i - range.start + 1} of ${range.count}`, M, y, width, { size: 8, color: MUTED, align: "right" });
    }
    doc.end();
    return done;
  }

  return { heading, paragraph, infoGrid, stats, table, finish };
}
