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
  texts() { return this.children.map((c) => c.getText()); }
}

function makeSandbox(paragraphTexts) {
  const body = new FakeBody(paragraphTexts);
  const doc = { getBody: () => body };
  const props = new Map([["SECRET", "s3cr3t"], ["DOC_ID", "fake-doc"]]);
  const sandbox = {
    console,
    DocumentApp: {
      ElementType: { PARAGRAPH: "PARAGRAPH" },
      openById: () => doc,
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
      formatDate: (date, tz, _pattern, _locale) => {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: tz, month: "short", day: "numeric", year: "numeric",
        }).formatToParts(date);
        const get = (t) => parts.find((p) => p.type === t).value;
        return `${get("month")} ${get("day")}, ${get("year")}`;
      },
    },
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, "Code.gs"), "utf8");
  vm.runInContext(code, sandbox);
  return { sandbox, body };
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

// 9. Slash-total notation preserved and total refreshed from payload
{
  const { sandbox, body } = makeSandbox(["Manga D — 9.6 — Ch. 40/40.5 — May 23, 2026"]);
  post(sandbox, { kind: "progress", secret: "s3cr3t", event_id: "e1", title: "Manga D", chapter: 41, latest_chapter: 42.5, read_at: T(2026, 12, 1) });
  check("slash total updated", body.texts()[0] === "Manga D — 9.6 — Ch. 41/42.5 — Dec 1, 2026", body.texts()[0]);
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
