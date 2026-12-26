/**
 * Mihon GoogleDoc sync endpoint.
 *
 * Receives desired-state progress and read events from the Mihon fork's
 * GoogleDoc tracker and updates chapter tokens in the tracking document in
 * place. Ratings, quotes, tier headings and historical dates are never
 * rewritten; only the chapter segment and the date following it are
 * machine-owned.
 *
 * Script Properties required:
 *   DOC_ID   - id of the Google Doc to update
 *   SECRET   - shared secret the tracker sends with every request
 * Optional:
 *   SHEET_ID - id of the companion Google Sheet for raw reading history
 */

var EM_DASH = " — ";
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
var SESSION_GAP_MS = 30 * 24 * 60 * 60 * 1000;
var RECENT_LIMIT = 5;
var HISTORY_SHEET_NAME = "History";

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
  var docId = props.getProperty("DOC_ID");
  var secret = props.getProperty("SECRET");
  if (!payload || typeof payload !== "object") {
    return { status: "error", reason: "bad_request" };
  }
  if (!docId || !secret || payload.secret !== secret) {
    return { status: "error", reason: "unauthorized" };
  }
  if (payload.kind === "ping") {
    try {
      DocumentApp.openById(docId);
    } catch (err) {
      return { status: "error", reason: "doc_unavailable" };
    }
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

  var doc = DocumentApp.openById(docId);
  var body = doc.getBody();
  var matches = findMatches_(body, payload);
  if (matches.length > 1) {
    return { status: "ok", reason: "ambiguous", current_chapter: null };
  }

  var key = stateKey_(docId, matches.length === 1 ? matches[0].parsed.titleSeg : payload.title);
  var state = loadState_(props, key);
  var eventId = payload.event_id || "";
  var eventMs = typeof payload.read_at === "number" ? payload.read_at : null;

  if (eventId && state.lastEventId === eventId) {
    return { status: "ok", reason: "duplicate", current_chapter: state.currentChapter };
  }
  if (
    payload.kind === "read" &&
    eventMs !== null &&
    state.lastEventAt !== null &&
    eventMs < state.lastEventAt
  ) {
    return { status: "ok", reason: "stale", current_chapter: state.currentChapter };
  }

  var reason;
  if (matches.length === 1) {
    reason = applyToEntry_(matches[0].paragraph, matches[0].parsed, payload, state, eventMs);
  } else if (payload.kind === "progress") {
    // Do not dump unmatched historical favorites into the Doc during login backfill.
    return { status: "ok", reason: "ignored-backfill", current_chapter: null };
  } else {
    reason = appendEntry_(body, payload, state, eventMs);
  }

  if (reason !== "unparsed" && reason !== "already-ahead") {
    state.lastEventId = eventId;
  }
  saveState_(props, key, state);

  if (payload.kind === "read" && reason !== "duplicate" && reason !== "stale") {
    var entryTitle = matches.length === 1 ? matches[0].parsed.titleSeg : payload.title;
    var isReread = reason === "reread" || state.sessionStart !== null;
    updateRecentlyActive_(body, entryTitle, payload.chapter, eventMs, isReread);
    appendHistoryRow_(props, entryTitle, payload.chapter, eventMs, isReread, reason, eventId);
  }
  return { status: "ok", reason: reason, current_chapter: state.currentChapter };
}

function appendHistoryRow_(props, title, chapter, eventMs, isReread, reason, eventId) {
  var sheetId = props.getProperty("SHEET_ID");
  if (!sheetId) return;
  try {
    var ss = SpreadsheetApp.openById(sheetId);
    var sheet = ss.getSheetByName(HISTORY_SHEET_NAME);
    if (!sheet) {
      sheet = ss.insertSheet(HISTORY_SHEET_NAME);
      sheet.appendRow(["timestamp_iso", "date", "title", "chapter", "type", "reread", "event_id"]);
    }
    var iso = eventMs !== null ? new Date(eventMs).toISOString() : "";
    var dateStr = eventMs !== null ? formatDate_(eventMs) : "date unavailable";
    sheet.appendRow([
      iso,
      dateStr,
      title,
      chapter,
      reason,
      isReread ? "yes" : "no",
      eventId || "",
    ]);
  } catch (err) {
    // History sheet failure must not block or roll back the Doc update.
    console.warn("History sheet append failed: " + err);
  }
}

function updateRecentlyActive_(body, title, chapter, eventMs, isReread) {
  var headingIdx = -1;
  for (var i = 0; i < body.getNumChildren(); i++) {
    var child = body.getChild(i);
    if (child.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
    var text = child.getText().trim();
    if (/^Recently Active\b/i.test(text)) {
      headingIdx = i;
      break;
    }
  }
  if (headingIdx < 0) return;

  var dateStr = eventMs !== null ? formatDate_(eventMs) : "date unavailable";
  var label = isReread ? " (reread)" : "";
  var newLine = "- " + title + EM_DASH + "Ch. " + formatChapter_(chapter) + label + " · " + dateStr;

  var normNew = normalizeTitle_(title);
  var existing = [];
  for (var j = headingIdx + 1; j < body.getNumChildren(); j++) {
    var p = body.getChild(j);
    if (p.getType() !== DocumentApp.ElementType.PARAGRAPH) break;
    var line = p.getText();
    if (!/^-\s+/.test(line)) break;
    existing.push({ index: j, paragraph: p, text: line });
  }

  var lines = [newLine];
  for (var k = 0; k < existing.length && lines.length < RECENT_LIMIT; k++) {
    var itemTitle = existing[k].text.replace(/^-\s+/, "").split(EM_DASH)[0];
    if (normalizeTitle_(itemTitle) !== normNew) {
      lines.push(existing[k].text);
    }
  }

  for (var m = existing.length - 1; m >= 0; m--) {
    body.removeChild(existing[m].paragraph);
  }
  for (var n = 0; n < lines.length; n++) {
    body.insertParagraph(headingIdx + 1 + n, lines[n]);
  }
}

function findMatches_(body, payload) {
  var candidates = titleCandidates_(payload);
  var matches = [];
  var skipSection = false;
  for (var i = 0; i < body.getNumChildren(); i++) {
    var child = body.getChild(i);
    if (child.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
    var text = child.getText().trim();
    if (/^(Recently Active|Scratch Notes)\b/i.test(text)) {
      skipSection = true;
      continue;
    }
    if (skipSection) {
      if (/^(9\.|8s|Low 8s|7s|Other|Inbox|Full Reading)/i.test(text)) {
        skipSection = false;
      } else {
        continue;
      }
    }
    if (/^-\s+/.test(text)) continue;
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
      dateSeg: parts.slice(3).join(EM_DASH).trim(),
    };
  } else if (parts.length === 3 && isChapterSegment_(parts[2].trim())) {
    parsed = {
      titleSeg: parts[0],
      chapterSeg: parts[2].trim(),
      dateSeg: "",
    };
  } else if (parts.length === 3 && isChapterSegment_(parts[1].trim())) {
    parsed = {
      titleSeg: parts[0],
      chapterSeg: parts[1].trim(),
      dateSeg: parts[2],
    };
  } else if (parts.length === 2 && isChapterSegment_(parts[1].trim())) {
    parsed = {
      titleSeg: parts[0],
      chapterSeg: parts[1].trim(),
      dateSeg: "",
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
  var numeric = seg.match(/^Ch\.\s*(\d+(?:\.\d+)?)(?:\/(.+))?$/i);
  if (numeric) {
    return { type: "numeric", value: parseFloat(numeric[1]), suffix: numeric[2] || null };
  }
  if (/^Complete\b/i.test(seg)) {
    return { type: "complete" };
  }
  return { type: "other" };
}

function applyToEntry_(paragraph, parsed, payload, state, eventMs) {
  var seg = parsed.chapterInfo;
  var incoming = payload.chapter;
  var dateMatch = parsed.dateSeg.match(/^([A-Z][a-z]{2} \d{1,2}, \d{4})/);

  if (state.currentChapter === null && seg.type === "numeric") {
    state.currentChapter = seg.value;
    state.maxChapter = Math.max(state.maxChapter || 0, seg.value);
    if (dateMatch && state.lastEventAt === null) {
      state.lastEventAt = parseDocDate_(dateMatch[1]);
    }
  }

  if (payload.kind === "progress") {
    // Progress is an enrollment/status backfill: never rewrite historical dates,
    // never interrupt an active reread, and never overwrite a Complete marker.
    if (state.sessionStart !== null) {
      return "reread-active";
    }
    if (seg.type !== "numeric") {
      state.currentChapter = incoming;
      state.maxChapter = Math.max(state.maxChapter || 0, incoming);
      return "complete";
    }
    if (incoming <= seg.value) {
      return "already-ahead";
    }
    var progressSuffix = updatedSuffix_(seg.suffix, incoming, payload.latest_chapter);
    replaceLiteral_(
      paragraph,
      parsed.chapterSeg,
      "Ch. " + formatChapter_(incoming) + (progressSuffix !== null ? "/" + progressSuffix : ""),
    );
    state.currentChapter = incoming;
    state.maxChapter = Math.max(state.maxChapter || 0, incoming);
    return "applied";
  }

  if (seg.type === "complete") {
    var completeIsNew = false;
    if (payload.kind === "read" && state.currentChapter === null && eventMs !== null) {
      completeIsNew = true;
      state.sessionStart = incoming;
      state.sessionLast = incoming;
      state.sessionLastAt = eventMs;
      state.lastEventAt = eventMs;
    } else {
      completeIsNew = transitionSession_(state, incoming, eventMs);
      if (state.currentChapter === null) {
        state.currentChapter = incoming;
      }
    }
    state.currentChapter = incoming;
    state.maxChapter = Math.max(state.maxChapter || 0, incoming);
    if (completeIsNew && eventMs !== null) {
      appendRereadSuffix_(paragraph, eventMs, state);
      return "reread";
    }
    return "complete";
  }

  if (seg.type !== "numeric") {
    return "unparsed";
  }

  var newSession = transitionSession_(state, incoming, eventMs);
  var newChapterSeg = "Ch. " + formatChapter_(incoming) +
    (updatedSuffix_(seg.suffix, incoming, payload.latest_chapter) !== null
      ? "/" + updatedSuffix_(seg.suffix, incoming, payload.latest_chapter)
      : "");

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
    if (oldLiteral === newLiteral) {
      oldLiteral = parsed.chapterSeg;
      newLiteral = newChapterSeg;
    }
    replaceLiteral_(paragraph, oldLiteral, newLiteral);
  }

  if (newSession && eventMs !== null) {
    appendRereadSuffix_(paragraph, eventMs, state);
  }

  state.currentChapter = incoming;
  state.maxChapter = Math.max(state.maxChapter || 0, incoming);
  return newSession ? "reread" : (changed ? "applied" : "duplicate");
}

// Returns true when this event starts a new reread session. Sessions continue
// below the previous maximum and end when chapters pass that maximum; a
// month-long gap below the maximum starts a new session.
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
    eventMs !== null &&
    state.sessionLastAt !== null &&
    eventMs - state.sessionLastAt >= SESSION_GAP_MS &&
    incoming < prevMax
  ) {
    isNew = true;
  } else if (incoming < prevCurrent && eventMs !== null && state.sessionLastAt !== null) {
    // A backwards jump within a session that is older than the session's
    // latest event is a replay of an earlier chapter; leave session intact.
  }

  if (isNew) {
    state.sessionStart = incoming;
    state.sessionLast = incoming;
    state.sessionLastAt = eventMs;
  } else if (state.sessionStart !== null) {
    if (incoming > state.sessionLast) {
      state.sessionLast = incoming;
    }
    if (eventMs !== null && (state.sessionLastAt === null || eventMs > state.sessionLastAt)) {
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
  var rereadStr = formatDate_(eventMs);
  if (parsed.dateSeg.indexOf(", Reread " + rereadStr) >= 0) return;

  var addition = "";
  var firstLine = String(paragraph.getText()).split("\n")[0];
  if (state.firstReadDate && firstLine.indexOf("First read ") < 0) {
    addition += ", First read " + formatDate_(state.firstReadDate);
  }
  addition += ", Reread " + rereadStr;

  if (!parsed.dateSeg) {
    var plainReread = (state.firstReadDate && firstLine.indexOf("First read ") < 0
      ? "First read " + formatDate_(state.firstReadDate) + ", "
      : "") + "Reread " + rereadStr;
    var withSeparator = parsed.chapterSeg + EM_DASH;
    if (paragraph.getText().indexOf(withSeparator) >= 0) {
      replaceLiteral_(paragraph, withSeparator, withSeparator + plainReread);
    } else {
      replaceLiteral_(paragraph, parsed.chapterSeg, withSeparator + plainReread);
    }
  } else {
    replaceLiteral_(paragraph, parsed.dateSeg, parsed.dateSeg + addition);
  }
}

function appendEntry_(body, payload, state, eventMs) {
  var dateStr = eventMs !== null ? formatDate_(eventMs) : "date unavailable";
  var line = payload.title.replace(/[\n\r]/g, " ").replace(/ — /g, " - ") +
    EM_DASH + "Ch. " + formatChapter_(payload.chapter) + EM_DASH + dateStr;
  var inboxInsertAt = findInboxInsertIndex_(body);
  var coverBlob = fetchCoverBlob_(payload.title, payload.alt_titles || []);
  if (inboxInsertAt >= 0) {
    if (coverBlob) {
      var imgPara = body.insertParagraph(inboxInsertAt, "");
      var img = imgPara.appendInlineImage(coverBlob);
      img.setHeight(82).setWidth(58);
      body.insertParagraph(inboxInsertAt + 1, line);
    } else {
      body.insertParagraph(inboxInsertAt, line);
    }
  } else {
    if (coverBlob) {
      var endImgPara = body.appendParagraph("");
      var endImg = endImgPara.appendInlineImage(coverBlob);
      endImg.setHeight(82).setWidth(58);
    }
    body.appendParagraph(line);
  }
  state.currentChapter = payload.chapter;
  state.maxChapter = Math.max(state.maxChapter || 0, payload.chapter);
  state.lastEventAt = eventMs;
  if (payload.kind === "read" && eventMs !== null) {
    state.firstReadDate = eventMs;
  }
  return "appended";
}

function fetchCoverBlob_(title, altTitles) {
  if (typeof UrlFetchApp === "undefined") return null;
  var queries = [title].concat(altTitles || []);
  var query = "query ($search: String) { Media(search: $search, type: MANGA) { coverImage { large } } }";
  for (var i = 0; i < Math.min(queries.length, 3); i++) {
    var q = String(queries[i] || "").trim();
    if (!q) continue;
    try {
      var resp = UrlFetchApp.fetch("https://graphql.anilist.co", {
        method: "post",
        contentType: "application/json",
        muteHttpExceptions: true,
        payload: JSON.stringify({ query: query, variables: { search: q } }),
      });
      if (resp.getResponseCode() !== 200) continue;
      var data = JSON.parse(resp.getContentText());
      var coverUrl = data && data.data && data.data.Media && data.data.Media.coverImage && data.data.Media.coverImage.large;
      if (!coverUrl) continue;
      var imgResp = UrlFetchApp.fetch(coverUrl, { muteHttpExceptions: true });
      if (imgResp.getResponseCode() === 200) {
        return imgResp.getBlob();
      }
    } catch (err) {
      // Fail soft: text entry still saves even if cover lookup fails.
    }
  }
  return null;
}

function findInboxInsertIndex_(body) {
  for (var i = 0; i < body.getNumChildren(); i++) {
    var child = body.getChild(i);
    if (child.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
    var text = child.getText().trim();
    if (/^Inbox\b/i.test(text)) {
      var insertAt = i + 1;
      for (var j = i + 1; j < body.getNumChildren(); j++) {
        var next = body.getChild(j);
        if (next.getType() !== DocumentApp.ElementType.PARAGRAPH) break;
        var nextText = next.getText().trim();
        if (/^(Scratch Notes|Full Reading History)\b/i.test(nextText)) break;
        insertAt = j + 1;
      }
      return insertAt;
    }
  }
  return -1;
}

function replaceLiteral_(paragraph, oldStr, newStr) {
  if (!oldStr) {
    throw new Error("Refusing to replace an empty string");
  }
  paragraph.replaceText(escapeRegExp_(oldStr), newStr);
  if (paragraph.getText().indexOf(newStr) < 0) {
    throw new Error("Document text changed unexpectedly during sync");
  }
}

function escapeRegExp_(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function updatedSuffix_(existingSuffix, targetChapter, latestChapter) {
  if (existingSuffix === null || existingSuffix === undefined) {
    return typeof latestChapter === "number" && isFinite(latestChapter) && latestChapter > targetChapter
      ? formatChapter_(latestChapter)
      : null;
  }
  var numericSuffix = existingSuffix.match(/^\d+(?:\.\d+)?$/);
  if (!numericSuffix) {
    return existingSuffix;
  }
  var suffixValue = parseFloat(existingSuffix);
  if (
    typeof latestChapter === "number" &&
    isFinite(latestChapter) &&
    latestChapter > suffixValue &&
    latestChapter > targetChapter
  ) {
    return formatChapter_(latestChapter);
  }
  return existingSuffix;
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

function stateKey_(docId, title) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    normalizeTitle_(title),
  );
  var hex = digest.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? "0" + v : v;
  }).join("");
  return "state:" + docId + ":" + hex;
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
      lastEventId: "",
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
      lastEventId: "",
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
  var parts = Utilities.formatDate(new Date(ms), Session.getScriptTimeZone(), "yyyy-MM-dd")
    .split("-")
    .map(Number);
  return MONTHS[parts[1] - 1] + " " + parts[2] + ", " + parts[0];
}

function parseDocDate_(s) {
  var m = String(s).match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/);
  if (!m) return null;
  var month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  return new Date(parseInt(m[3], 10), month, parseInt(m[2], 10), 12).getTime();
}
