// Local logic tests for Code.gs using stubbed Apps Script globals.
// Run: node test_logic.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

class FakeParagraph {
  constructor(text) { this.text = text; }
  getType() { return "PARAGRAPH"; }
  getText() { return this.text; }
  replaceText(pattern, replacement) {
    const re = new RegExp(pattern, "g");
    this.text = this.text.replace(re, () => replacement);
    return this;
  }
}

class FakeBody {
  constructor(paragraphs) { this.children = paragraphs.map((t) => new FakeParagraph(t)); }
  getNumChildren() { return this.children.length; }
  getChild(i) { return this.children[i]; }
  appendParagraph(text) {
    const p = new FakeParagraph(text);
    this.children.push(p);
    return p;
  }
  insertParagraph(index, text) {
    const p = new FakeParagraph(text);
    this.children.splice(index, 0, p);
    return p;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
  }
  texts() { return this.children.map((c) => c.getText()); }
}

function makeSandbox(paragraphTexts, extraProps = {}) {
  const body = new FakeBody(paragraphTexts);
  const doc = { getBody: () => body };
  const props = new Map([["SECRET", "s3cr3t"], ["DOC_ID", "fake-doc"], ...Object.entries(extraProps)]);
  const sheets = new Map();
  const makeSheet = (name) => {
    const rows = [];
    const sheet = { name, rows, appendRow: (r) => rows.push(r) };
    sheets.set(name, sheet);
    return sheet;
  };
  const sandbox = {
    console,
    DocumentApp: {
      ElementType: { PARAGRAPH: "PARAGRAPH" },
      openById: () => doc,
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: (name) => sheets.get(name) || null,
        insertSheet: (name) => makeSheet(name),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => props.set(k, v),
      }),
    },
    LockService: {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }),
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: (s) => ({ setMimeType: () => ({ text: s }) }),
    },
    Session: {
      getScriptTimeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: "SHA_256" },
      computeDigest: (_algo, value) => Array.from(require("crypto").createHash("sha256").update(value).digest()),
      formatDate: (date, tz, _pattern) => {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: tz, month: "2-digit", day: "2-digit", year: "numeric",
        }).formatToParts(date);
        const get = (t) => parts.find((p) => p.type === t).value;
        return `${get("year")}-${get("month")}-${get("day")}`;
      },
    },
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, "Code.gs"), "utf8");
  vm.runInContext(code, sandbox);
  return { sandbox, body, sheets };
}

function post(sandbox, payload) {
  const out = sandbox.doPost({ postData: { contents: JSON.stringify(payload) } });
  return JSON.parse(out.text);
}

const T = (y, m, d) => Date.UTC(y, m - 1, d, 12);
let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("PASS", name); }
  else { failed++; console.log("FAIL", name, extra !== undefined ? JSON.stringify(extra) : ""); }
}

// 1. Rated entry: read event updates chapter + date, preserves rating/quotes/First read
{
  const { sandbox, body } = makeSandbox([
    "9.0–9.49 — Peakable",
    "Manga A (English A) — 9.4 — Ch. 40 — May 1, 2026, First read Jan 2, 2025\n“a quote”",
    "WIP dump notes",
  ]);
  const r = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga A", alt_titles: ["English A"], chapter: 41, read_at: T(2026, 12, 15) });
  check("rated read applied", r.status === "ok" && r.reason === "applied", r);
  check("rated text preserved", body.texts()[1] === "Manga A (English A) — 9.4 — Ch. 41 — Dec 15, 2026, First read Jan 2, 2025\n“a quote”", body.texts()[1]);

  // 2. Progress kind must not regress a newer doc chapter
  const r2 = post(sandbox, { kind: "progress", secret: "s3cr3t", event_id: "e2", title: "Manga A", chapter: 40, read_at: T(2026, 1, 1) });
  check("progress no-regress", r2.reason === "already-ahead" && body.texts()[1].includes("Ch. 41"), r2);

  // 3. Reread: jump back starts a session, appends Reread suffix, keeps First read
  const r3 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e3", title: "English A", chapter: 10, read_at: T(2027, 1, 3) });
  check("reread reason", r3.reason === "reread", r3);
  check("reread suffix", body.texts()[1] === "Manga A (English A) — 9.4 — Ch. 10 — Jan 3, 2027, First read Jan 2, 2025, Reread Jan 3, 2027\n“a quote”", body.texts()[1]);

  // 4. Continuing the reread does not append a second suffix
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e4", title: "Manga A", chapter: 11, read_at: T(2027, 1, 4) });
  const count = (body.texts()[1].match(/, Reread /g) || []).length;
  check("reread continues once", count === 1 && body.texts()[1].includes("Ch. 11 — Jan 4, 2027"), body.texts()[1]);

  // 5. Duplicate event (same chapter) is a no-op
  const r5 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e4", title: "Manga A", chapter: 11, read_at: T(2027, 1, 4) });
  check("duplicate no-op", r5.reason === "duplicate", r5);
}

// 6. Unparsed segment skipped untouched
{
  const { sandbox, body } = makeSandbox(["Manga B — 7.8 — chapter unknown — date unavailable"]);
  const r = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga B", chapter: 12, read_at: T(2026, 12, 15) });
  check("unparsed skipped", r.reason === "unparsed" && body.texts()[0] === "Manga B — 7.8 — chapter unknown — date unavailable", r);
}

// 7. Complete entry: progress no-op; later backward reads eventually append Reread after completion date
{
  const { sandbox, body } = makeSandbox(["Manga C — 9.2 — Complete — Oct 29, 2022"]);
  const r = post(sandbox, { kind: "progress", secret: "s3cr3t", event_id: "e1", title: "Manga C", chapter: 182, read_at: T(2022, 10, 29) });
  check("complete progress no-op", r.reason === "complete" && body.texts()[0] === "Manga C — 9.2 — Complete — Oct 29, 2022", r);
  const r2 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "Manga C", chapter: 5, read_at: T(2026, 12, 1) });
  check("complete reread starts", r2.reason === "reread" && body.texts()[0] === "Manga C — 9.2 — Complete — Oct 29, 2022, Reread Dec 1, 2026", body.texts()[0]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e3", title: "Manga C", chapter: 3, read_at: T(2026, 12, 10) });
  check("complete reread continues within gap", body.texts()[0] === "Manga C — 9.2 — Complete — Oct 29, 2022, Reread Dec 1, 2026", body.texts()[0]);
  const r4 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e4", title: "Manga C", chapter: 2, read_at: T(2027, 1, 20) });
  check("complete reread after gap restarts", r4.reason === "reread" && body.texts()[0] === "Manga C — 9.2 — Complete — Oct 29, 2022, Reread Dec 1, 2026, Reread Jan 20, 2027", body.texts()[0]);
}

// 8. Unmatched appends to dump (end of body), then matches appended shape on next event
{
  const { sandbox, body } = makeSandbox(["Existing — 9.0 — Ch. 3 — Jan 1, 2026"]);
  const r = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Brand New", chapter: 7, read_at: T(2026, 12, 15) });
  check("appended", r.reason === "appended" && body.texts()[1] === "Brand New — Ch. 7 — Dec 15, 2026", body.texts());
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "Brand New", chapter: 8, read_at: T(2026, 12, 16) });
  check("appended updates in place", body.texts().length === 2 && body.texts()[1] === "Brand New — Ch. 8 — Dec 16, 2026", body.texts());
  // Reread of the appended entry gains First read (created-by-script) + Reread suffixes
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e3", title: "Brand New", chapter: 2, read_at: T(2027, 2, 1) });
  check("appended reread gains First read", body.texts()[1] === "Brand New — Ch. 2 — Feb 1, 2027, First read Dec 15, 2026, Reread Feb 1, 2027", body.texts()[1]);
}

// 9. Slash-total notation preserved and total refreshed from payload (read event)
{
  const { sandbox, body } = makeSandbox(["Manga D — 9.6 — Ch. 40/40.5 — May 23, 2026"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga D", chapter: 41, latest_chapter: 42.5, read_at: T(2026, 12, 1) });
  check("slash total updated", body.texts()[0] === "Manga D — 9.6 — Ch. 41/42.5 — Dec 1, 2026", body.texts()[0]);
}

// 9b. Slash-total never downgrades or overwrites non-numeric suffixes
{
  const { sandbox, body } = makeSandbox([
    "Manga D2 — 9.6 — Ch. 40/40.5 — May 23, 2026",
    "Manga D3 — 9.0 — Ch. 40/ongoing — May 23, 2026",
  ]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga D2", chapter: 20, latest_chapter: 12, read_at: T(2026, 12, 1) });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "Manga D3", chapter: 41, latest_chapter: 43, read_at: T(2026, 12, 1) });
  check("slash suffix not downgraded", body.texts()[0] === "Manga D2 — 9.6 — Ch. 20/40.5 — Dec 1, 2026, Reread Dec 1, 2026", body.texts()[0]);
  check("non-numeric slash suffix preserved", body.texts()[1] === "Manga D3 — 9.0 — Ch. 41/ongoing — Dec 1, 2026", body.texts()[1]);
}

// 10. Ambiguous titles fail loud, untouched
{
  const { sandbox, body } = makeSandbox([
    "Same Title — 9.0 — Ch. 3 — Jan 1, 2026",
    "Same Title — 8.0 — Ch. 5 — Jan 2, 2026",
  ]);
  const r = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Same Title", chapter: 9, read_at: T(2026, 12, 15) });
  check("ambiguous untouched", r.reason === "ambiguous" && body.texts()[0].includes("Ch. 3") && body.texts()[1].includes("Ch. 5"), r);
}

// 11. date unavailable: chapter updates, date segment untouched
{
  const { sandbox, body } = makeSandbox(["Manga E — 8.0 — Ch. 5 — date unavailable"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga E", chapter: 6, read_at: T(2026, 12, 15) });
  check("date unavailable preserved", body.texts()[0] === "Manga E — 8.0 — Ch. 6 — date unavailable", body.texts()[0]);
}

// 12. A later reread starting at the same chapter where the previous one ended
{
  const { sandbox, body } = makeSandbox(["Manga F — 8.5 — Ch. 20 — Jan 1, 2026"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga F", chapter: 12, read_at: T(2026, 3, 1) });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "Manga F", chapter: 21, read_at: T(2026, 4, 1) });
  const r3 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e3", title: "Manga F", chapter: 21, read_at: T(2026, 9, 1) });
  check("same-chapter reread after gap", r3.reason === "reread" && body.texts()[0].includes("Reread Mar 1, 2026") && body.texts()[0].includes("Reread Sep 1, 2026"), body.texts()[0]);
}

// 13. Auth + ping
{
  const { sandbox } = makeSandbox([]);
  check("ping ok", post(sandbox, { kind: "ping", secret: "s3cr3t" }).status === "ok");
  check("wrong secret rejected", post(sandbox, { kind: "ping", secret: "nope" }).reason === "unauthorized");
  check("bad payload", post(sandbox, { kind: "read", secret: "s3cr3t", title: "", chapter: 1 }).reason === "bad_request");
}

// 14. H3: stale out-of-order replay is dropped without regressing chapter or date
{
  const { sandbox, body } = makeSandbox(["Manga I — 9.0 — Ch. 40 — Jan 1, 2026"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "new", title: "Manga I", chapter: 21, read_at: T(2026, 6, 1) });
  const stale = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "old", title: "Manga I", chapter: 20, read_at: T(2026, 5, 1) });
  check("stale replay dropped", stale.reason === "stale" && body.texts()[0] === "Manga I — 9.0 — Ch. 21 — Jun 1, 2026, Reread Jun 1, 2026", body.texts()[0]);
}

// 15. H4: progress event never rewrites the historical date
{
  const { sandbox, body } = makeSandbox(["Manga H — 9.4 — Ch. 41 — May 1, 2026"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "r1", title: "Manga H", chapter: 10, read_at: T(2026, 12, 15) });
  const r2 = post(sandbox, { kind: "progress", secret: "s3cr3t", event_id: "p1", title: "Manga H", chapter: 41, read_at: T(2026, 12, 15) });
  check("progress preserves date", r2.reason === "reread-active" && body.texts()[0] === "Manga H — 9.4 — Ch. 10 — Dec 15, 2026, Reread Dec 15, 2026", body.texts()[0]);
}

// 16. M1: active reread session restarts after a month-long gap
{
  const { sandbox, body } = makeSandbox(["Manga G — 9.0 — Ch. 40 — Jan 1, 2026"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga G", chapter: 10, read_at: T(2026, 3, 1) });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "Manga G", chapter: 20, read_at: T(2026, 3, 5) });
  const r3 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e3", title: "Manga G", chapter: 25, read_at: T(2026, 5, 10) });
  check("active session gap restart", r3.reason === "reread" && body.texts()[0].includes("Reread May 10, 2026"), body.texts()[0]);
}

// 17. M2: fresh-state Complete entry starts reread on first read event
{
  const { sandbox, body } = makeSandbox(["Manga C2 — 9.2 — Complete — Oct 29, 2022"]);
  const r = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "c1", title: "Manga C2", chapter: 5, read_at: T(2026, 12, 1) });
  check("fresh complete reread", r.reason === "reread" && body.texts()[0] === "Manga C2 — 9.2 — Complete — Oct 29, 2022, Reread Dec 1, 2026", body.texts()[0]);
}

// 18. M4/M5: non-Latin and punctuation titles do not share state; DOC_ID namespaces state
{
  const { sandbox, body } = makeSandbox([
    "薬屋のひとりごと — 9.0 — Ch. 20 — Jan 1, 2026",
    "呪術廻戦 — 8.0 — Ch. 10 — Feb 1, 2026",
    "Manga A — 9.0 — Ch. 50 — Jan 1, 2026",
    "Manga-A — 8.0 — Ch. 10 — Jan 1, 2026",
  ]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "薬屋のひとりごと", chapter: 21, read_at: T(2026, 12, 1) });
  const r2 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "呪術廻戦", chapter: 11, read_at: T(2026, 12, 2) });
  check("non-Latin titles isolated", r2.reason === "applied" && !body.texts()[1].includes("Reread"), body.texts()[1]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e3", title: "Manga A", chapter: 51, read_at: T(2026, 12, 1) });
  const r4 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e4", title: "Manga-A", chapter: 11, read_at: T(2026, 12, 2) });
  check("punctuation titles isolated", r4.reason === "applied" && !body.texts()[3].includes("Reread"), body.texts()[3]);
}

// 19. M13: rated entry with missing date parses; empty date segment is safe on reread
{
  const { sandbox, body } = makeSandbox([
    "Manga O — 9.0 — Ch. 5",
    "Manga J — 9.0 — Ch. 5 — ",
  ]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e1", title: "Manga O", chapter: 6, read_at: T(2026, 12, 1) });
  check("rated missing date parsed", body.texts().length === 2 && body.texts()[0] === "Manga O — 9.0 — Ch. 6", body.texts());
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "e2", title: "Manga J", chapter: 3, read_at: T(2026, 12, 1) });
  check("empty date safe on reread", body.texts()[1] === "Manga J — 9.0 — Ch. 3 — Reread Dec 1, 2026", body.texts()[1]);
}

// 20. event_id dedupe
{
  const { sandbox, body } = makeSandbox(["Manga P — 8.0 — Ch. 5 — Jan 1, 2026"]);
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "same-id", title: "Manga P", chapter: 6, read_at: T(2026, 12, 1) });
  const r = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "same-id", title: "Manga P", chapter: 6, read_at: T(2026, 12, 1) });
  check("event_id dedupe", r.reason === "duplicate" && body.texts()[0] === "Manga P — 8.0 — Ch. 6 — Dec 1, 2026", body.texts()[0]);
}

// 21. Companion Reading History Sheet logs read/reread events only (no progress/duplicate/stale)
{
  const { sandbox, sheets } = makeSandbox(
    ["Manga Q — 9.0 — Ch. 20 — Jan 1, 2026"],
    { SHEET_ID: "fake-sheet" },
  );
  post(sandbox, { kind: "progress", secret: "s3cr3t", event_id: "p1", title: "Manga Q", chapter: 20 });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "r1", title: "Manga Q", chapter: 21, read_at: T(2026, 12, 10) });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "r1", title: "Manga Q", chapter: 21, read_at: T(2026, 12, 10) });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "r2", title: "Manga Q", chapter: 5, read_at: T(2026, 12, 11) });
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "r3", title: "Manga Q", chapter: 6, read_at: T(2026, 12, 12) });
  const rows = sheets.get("History").rows;
  check("sheet header + 3 read rows", rows.length === 4, rows);
  check("sheet flags reread session", rows[1][5] === "no" && rows[2][5] === "yes" && rows[3][5] === "yes", rows);
}

// 22. Recently Active block updates in place (newest first, deduped, capped at 5)
{
  const { sandbox, body } = makeSandbox([
    "Recently Active (auto — last 5)",
    "9.0 — Great",
    "M1 — 9.0 — Ch. 1 — Jan 1, 2026",
    "M2 — 9.0 — Ch. 1 — Jan 1, 2026",
    "M3 — 9.0 — Ch. 1 — Jan 1, 2026",
    "M4 — 9.0 — Ch. 1 — Jan 1, 2026",
    "M5 — 9.0 — Ch. 1 — Jan 1, 2026",
    "M6 — 9.0 — Ch. 1 — Jan 1, 2026",
  ]);
  for (let i = 1; i <= 6; i++) {
    post(sandbox, { kind: "read", secret: "s3cr3t", event_id: `ra-${i}`, title: `M${i}`, chapter: 2, read_at: T(2026, 12, i) });
  }
  post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "ra-2b", title: "M2", chapter: 3, read_at: T(2026, 12, 7) });
  const lines = body.texts().slice(1, 6);
  check("recently active capped at 5 newest", lines.length === 5 && lines[0].startsWith("- M2 — Ch. 3") && lines[1].startsWith("- M6 — Ch. 2"), lines);
  check("recently active deduped M2", lines.filter((l) => l.startsWith("- M2 ")).length === 1, lines);
  check("recently active preserves next heading", body.texts()[6] === "9.0 — Great", body.texts());
}

// 23. Duplicate lookup via alt-title must NOT collide with Recently Active line
{
  const { sandbox } = makeSandbox([
    "Recently Active",
    "9.0–9.49 — Peakable",
    "English Title (Japanese Alt) — 9.4 — Ch. 60 — Apr 30, 2026",
  ]);
  const r1 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "alt-1", title: "Japanese Alt", chapter: 61, read_at: T(2026, 12, 25) });
  const r2 = post(sandbox, { kind: "read", secret: "s3cr3t", event_id: "alt-1", title: "Japanese Alt", chapter: 61, read_at: T(2026, 12, 25) });
  check("alt-title dup skips Recently Active", r1.reason === "applied" && r2.reason === "duplicate", { r1, r2 });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
