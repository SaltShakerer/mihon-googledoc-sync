# GoogleDoc sync — pilot deployment

Pilot against a **copy** of the tracking Doc first. The original is only
pointed at after the pilot checks pass.

## 1. Make a pilot copy of the Doc

In Google Drive: right-click `Manga List Ratintg` → Make a copy. Note the
copy's document ID (the segment in its URL between `/d/` and `/edit`).

## 2. Create the Apps Script project

1. Go to https://script.google.com and create a new project.
2. Replace the contents of `Code.gs` with this repo's `apps-script/Code.gs`.
   In Project Settings: time zone should match your phone's (dates are
   always written in English `MMM d, yyyy` regardless of script locale).
3. Project Settings (gear icon) → Script properties → add:
   - `DOC_ID` = the pilot copy's document ID
   - `SECRET` = any long random string (you will reuse this in the app)

## 3. Deploy as a web app

1. Deploy → New deployment → type **Web app**.
2. Description: `Mihon GoogleDoc sync`.
3. Execute as: **Me**. Who has access: **Anyone**.
4. Deploy, authorize the requested Google Docs access if prompted, and copy
   the `/exec` URL. Keep this URL — future code updates must *edit* this
   deployment to a new version (Manage deployments → edit), which keeps the
   same URL. A second "New deployment" mints a different URL.

## 4. Install the fork and restore your library

1. Install the signed release APK from
   https://github.com/SaltShakerer/mihon-googledoc-sync/releases/latest/download/mihon-googledoc.apk
   It installs as `app.mihon.googledoc` alongside stock Mihon.
2. In stock Mihon: Settings → Backup → Create backup (`.tachibk`).
3. In the fork: Settings → Backup → Restore that backup.
4. **Only then** connect the tracker in step 5, so the enrollment sweep sees
   the restored library.

## 5. Connect the tracker

In the app: Settings → Tracking → **GoogleDoc** → Log in.

- Username field: the `/exec` URL from step 3.
- Password field: the `SECRET` value.

A successful login validates Doc access, drops any pre-login event queue,
and enrolls the existing library in the background (one progress update per
manga with a read chapter; dates stay untouched).

## 6. Pilot checks

1. Read the last page of a chapter of a manga that is in the pilot copy.
   The copy's entry should show the new chapter number and today's date,
   with rating, quotes and `First read ...` untouched.
2. Open a chapter you already read earlier in the series and scroll to its
   last page (a reread). The entry should move to that earlier chapter and
   append `, Reread <today>` to its date segment. Opening the Tracking
   dialog afterwards must **not** reset it back to the higher chapter.
3. Read a chapter of a manga that is **not** in the copy. A new one-line
   entry should appear at the very bottom of the document (in the WIP dump).
4. Go offline, read another chapter (or a reread), come back online. The
   queued update should arrive with the date it was actually read, in order,
   not the sync date.

## Updating the script afterwards (clasp)

Once the first deployment exists, code updates automate with
[clasp](https://github.com/google/clasp):

1. In this `apps-script/` directory: `npm install`
2. Copy `.clasp.json.example` to `.clasp.json` and set `scriptId` (Project
   Settings shows the Script ID). Optionally set `deploymentId` (the part
   after `/s/` in the `/exec` URL).
3. `npm run login` once (browser OAuth as the script owner).
4. `npm run push` pushes `Code.gs` + `appsscript.json` as a new version.
   You must then publish that version on the **existing** deployment:
   Manage deployments → edit → Version: New version → Deploy (same URL), or
   `clasp deploy --deploymentId <id>`. `npm run deploy` only pushes code;
   running plain `clasp deploy` without a deployment ID mints a new URL
   and leaves the app talking to the old code.

Script Properties (`DOC_ID`, `SECRET`) are not managed by clasp.

## 7. Go live

1. Script properties: set `DOC_ID` to the original Doc's ID.
2. Optional cleanup: delete pilot `state:*` script properties to reclaim quota
   (`state:*` keys are already namespaced by `DOC_ID`, so pilot state cannot
   collide with the live Doc).
3. No app change needed. Future script updates follow the clasp section above.
