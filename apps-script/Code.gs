/**
 * Mihon GoogleDoc sync endpoint.
 *
 * Receives desired-state progress events from the Mihon fork's GoogleDoc
 * tracker and updates chapter tokens in the tracking document in place.
 * Ratings, quotes, tier headings and historical dates are never rewritten;
 * only the chapter segment and the date following it are machine-owned.
 *
 * Script Properties required:
 *   DOC_ID  - id of the Google Doc to update
 *   SECRET  - shared secret the tracker sends with every request
 */

var EM_DASH = " — ";
var SESSION_GAP_MS = 30 * 24 * 60 * 60 * 1000;
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    return jsonOut_({ status: "busy", reason: "lock_timeout" });
  }
  try {
    return jsonOut_(handleEvent_(parsePayload_(e)));
  } finally {
    lock.releaseLock();
  }
}

function parsePayload_(e) {
  try {
    return JSON.parse(e.postData.contents);
  } catch (err) {
    return null;
  }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function handleEvent_(payload) {
  var props = PropertiesService.getScriptProperties();
  if (!payload || typeof payload !== "object") {
    return { status: "error", reason: "bad_request" };
  }
  if (payload.secret !== props.getProperty("SECRET")) {
    return { status: "error", reason: "unauthorized" };
  }
  if (payload.kind === "ping") {
    return { status: "ok", reason: "ping" };
  }
  if (payload.kind !== "read" && payload.kind !== "progress") {
    return { status: "error", reason: "bad_request" };
  }
  if (typeof payload.title !== "string" || !payload.title.trim()) {
    return { status: "error", reason: "bad_request" };
  }
  if (typeof payload.chapter !== "number" || !isFinite(payload.chapter) || payload.chapter < 0) {
    return { status: "error", reason: "bad_request" };
  }

  var doc = DocumentApp.openById(props.getProperty("DOC_ID"));
  var body = doc.getBody();
  var matches = findMatches_(body, payload);
  if (matches.length > 1) {
    return { status: "ok", reason: "ambiguous", current_chapter: null };
  }

  var key = stateKey_(matches.length === 1 ? matches[0].parsed.titleSeg : payload.title);
  var state = loadState_(props, key);
  var reason;

  if (matches.length === 1) {
    reason = applyToEntry_(matches[0].paragraph, matches[0].parsed, payload, state);
  } else {
    reason = appendEntry_(body, payload, state);
  }

  saveState_(props, key, state);
  return { status: "ok", reason: reason, current_chapter: state.currentChapter };
}

function findMatches_(body, payload) {
  var candidates = titleCandidates_(payload);
  var matches = [];
  for (var i = 0; i < body.getNumChildren(); i++) {
    var child = body.getChild(i);
    if (child.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
    var parsed = parseEntry_(child.getText());
    if (!parsed) continue;
    var entryCandidates = entryTitleCandidates_(parsed.titleSeg);
    if (candidates.some(function (c) { return entryCandidates.indexOf(c) >= 0; })) {
      matches.push({ paragraph: child, parsed: parsed });
    }
  }
  return matches;
}

function parseEntry_(text) {
  var firstLine = String(text).split("\n")[0];
  var parts = firstLine.split(EM_DASH);
  var parsed = null;

  if (parts.length >= 4 && isChapterSegment_(parts[2].trim())) {
    parsed = {
      titleSeg: parts[0],
      chapterSeg: parts[2].trim(),
      dateSeg: parts.slice(3).join(EM_DASH),
    };
  } else if (parts.length === 3 && isChapterSegment_(parts[1].trim())) {
    parsed = {
      titleSeg: parts[0],
      chapterSeg: parts[1].trim(),
      dateSeg: parts[2],
    };
  }
  if (!parsed) return null;

  parsed.chapterInfo = parseChapterSegment_(parsed.chapterSeg);
  return parsed;
}

function isChapterSegment_(seg) {
  return /^(Ch\.|Complete\b|chapter\b|dropped\b|reread\b)/i.test(seg);
}

function parseChapterSegment_(seg) {
  var numeric = seg.match(/^Ch\.\s*(\d+(?:\.\d+)?)(?:\/(.+))?$/);
  if (numeric) {
    return { type: "numeric", value: parseFloat(numeric[1]), suffix: numeric[2] || null };
  }
  if (/^Complete\b/.test(seg)) {
    return { type: "complete" };
  }
  return { type: "other" };
}

function applyToEntry_(paragraph, parsed, payload, state) {
  var seg = parsed.chapterInfo;
  var incoming = payload.chapter;
  var eventMs = typeof payload.read_at === "number" ? payload.read_at : null;

  if (state.currentChapter === null && seg.type === "numeric") {
    state.currentChapter = seg.value;
    state.maxChapter = Math.max(state.maxChapter || 0, seg.value);
  }

  if (seg.type === "complete") {
    if (state.currentChapter === null) {
      state.currentChapter = incoming;
      state.maxChapter = Math.max(state.maxChapter || 0, incoming);
    }
    if (payload.kind === "read" && transitionSession_(state, incoming, eventMs) && eventMs !== null) {
      appendRereadSuffix_(paragraph, eventMs, state);
      state.currentChapter = incoming;
      return "reread";
    }
    if (payload.kind === "read") state.currentChapter = incoming;
    state.maxChapter = Math.max(state.maxChapter || 0, incoming);
    return "complete";
  }

  if (seg.type !== "numeric") {
    return "unparsed";
  }

  var newSession = false;
  if (payload.kind === "read") {
    newSession = transitionSession_(state, incoming, eventMs);
  }

  var targetChapter = payload.kind === "read" ? incoming : Math.max(seg.value, incoming);
  var suffix = seg.suffix;
  if (suffix !== null && typeof payload.latest_chapter === "number") {
    suffix = formatChapter_(payload.latest_chapter);
  }
  var newChapterSeg = "Ch. " + formatChapter_(targetChapter) + (suffix !== null ? "/" + suffix : "");

  var dateMatch = parsed.dateSeg.match(/^([A-Z][a-z]{2} \d{1,2}, \d{4})/);
  var newDateStr = dateMatch ? dateMatch[1] : null;
  if (eventMs !== null && dateMatch) {
    var existingMs = parseDocDate_(dateMatch[1]);
    if (existingMs !== null && eventMs > existingMs) {
      newDateStr = formatDate_(eventMs);
    }
  }

  var changed = false;
  if (newChapterSeg !== parsed.chapterSeg) {
    changed = true;
  }
  if (dateMatch && newDateStr !== dateMatch[1]) {
    changed = true;
  }
  if (changed) {
    var oldLiteral = dateMatch ? parsed.chapterSeg + EM_DASH + dateMatch[1] : parsed.chapterSeg;
    var newLiteral = dateMatch ? newChapterSeg + EM_DASH + newDateStr : newChapterSeg;
    replaceLiteral_(paragraph, oldLiteral, newLiteral);
  }

  if (newSession && eventMs !== null) {
    appendRereadSuffix_(paragraph, eventMs, state);
  }

  state.currentChapter = payload.kind === "read" ? incoming : targetChapter;
  state.maxChapter = Math.max(state.maxChapter || 0, incoming, state.currentChapter);

  if (newSession) return "reread";
  if (!changed) {
    return payload.kind === "read" && incoming === seg.value ? "duplicate" : "already-ahead";
  }
  return "applied";
}

// Returns true when this event starts a new reread session. A session
// continues until its chapters pass the previous maximum; jumping backwards
// again after a month-long gap also starts a new session.
function transitionSession_(state, incoming, eventMs) {
  var prevCurrent = state.currentChapter;
  var prevMax = state.maxChapter || 0;
  var isNew = false;

  if (state.sessionStart === null) {
    if (prevCurrent !== null && incoming < prevCurrent) {
      isNew = true;
    } else if (
      prevCurrent !== null &&
      incoming <= prevCurrent &&
      eventMs !== null &&
      state.lastEventAt !== null &&
      eventMs - state.lastEventAt >= SESSION_GAP_MS
    ) {
      isNew = true;
    }
  } else if (incoming >= prevMax && incoming > state.sessionLast) {
    state.sessionStart = null;
    state.sessionLast = null;
    state.sessionLastAt = null;
  } else if (
    incoming < prevCurrent &&
    eventMs !== null &&
    state.sessionLastAt !== null &&
    eventMs - state.sessionLastAt >= SESSION_GAP_MS
  ) {
    isNew = true;
  }

  if (isNew) {
    state.sessionStart = incoming;
    state.sessionLast = incoming;
    state.sessionLastAt = eventMs;
  } else if (state.sessionStart !== null) {
    if (incoming > state.sessionLast) {
      state.sessionLast = incoming;
    }
    if (eventMs !== null) {
      state.sessionLastAt = eventMs;
    }
  }
  if (eventMs !== null) {
    state.lastEventAt = eventMs;
  }
  return isNew;
}

function appendRereadSuffix_(paragraph, eventMs, state) {
  var parsed = parseEntry_(paragraph.getText());
  if (!parsed) return;
  var dateSeg = parsed.dateSeg;
  var rereadStr = formatDate_(eventMs);
  if (dateSeg.indexOf(", Reread " + rereadStr) >= 0) return;

  var addition = "";
  var firstLine = String(paragraph.getText()).split("\n")[0];
  if (state.firstReadDate && firstLine.indexOf("First read ") < 0) {
    addition += ", First read " + formatDate_(state.firstReadDate);
  }
  addition += ", Reread " + rereadStr;
  replaceLiteral_(paragraph, dateSeg, dateSeg + addition);
}

function appendEntry_(body, payload, state) {
  var dateStr = typeof payload.read_at === "number" ? formatDate_(payload.read_at) : "date unavailable";
  var line = payload.title + EM_DASH + "Ch. " + formatChapter_(payload.chapter) + EM_DASH + dateStr;
  body.appendParagraph(line);
  state.currentChapter = payload.chapter;
  state.maxChapter = Math.max(state.maxChapter || 0, payload.chapter);
  if (payload.kind === "read" && typeof payload.read_at === "number") {
    state.firstReadDate = payload.read_at;
  }
  return "appended";
}

function replaceLiteral_(paragraph, oldStr, newStr) {
  paragraph.replaceText(escapeRegExp_(oldStr), newStr);
}

function escapeRegExp_(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titleCandidates_(payload) {
  var titles = [payload.title].concat(payload.alt_titles || []);
  return titles.map(normalizeTitle_);
}

function entryTitleCandidates_(titleSeg) {
  var stripped = titleSeg.replace(/\s*\([^)]*\)\s*$/, "");
  var candidates = [normalizeTitle_(titleSeg), normalizeTitle_(stripped)];
  var paren = titleSeg.match(/\(([^)]*)\)\s*$/);
  if (paren) {
    candidates.push(normalizeTitle_(paren[1]));
  }
  return candidates;
}

function normalizeTitle_(s) {
  return String(s)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function stateKey_(title) {
  return "state:" + normalizeTitle_(title).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
}

function loadState_(props, key) {
  var raw = props.getProperty(key);
  if (!raw) {
    return {
      currentChapter: null,
      maxChapter: 0,
      sessionStart: null,
      sessionLast: null,
      sessionLastAt: null,
      lastEventAt: null,
      firstReadDate: null,
    };
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    return {
      currentChapter: null,
      maxChapter: 0,
      sessionStart: null,
      sessionLast: null,
      sessionLastAt: null,
      lastEventAt: null,
      firstReadDate: null,
    };
  }
}

function saveState_(props, key, state) {
  props.setProperty(key, JSON.stringify(state));
}

function formatChapter_(n) {
  if (Number.isInteger(n)) return String(n);
  return String(parseFloat(Number(n).toFixed(2)));
}

function formatDate_(ms) {
  return Utilities.formatDate(new Date(ms), Session.getScriptTimeZone(), "MMM d, yyyy", "en-US");
}

function parseDocDate_(s) {
  var m = String(s).match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/);
  if (!m) return null;
  var month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  return new Date(parseInt(m[3], 10), month, parseInt(m[2], 10), 12).getTime();
}
