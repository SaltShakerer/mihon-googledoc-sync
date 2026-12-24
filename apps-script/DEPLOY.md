# GoogleDoc sync — pilot deployment

Pilot against a **copy** of the tracking Doc first. The original is only
pointed at after the pilot checks pass.

## 1. Make a pilot copy of the Doc

In Google Drive: right-click `Manga List Ratintg` → Make a copy. Note the
copy's document ID (the segment in its URL between `/d/` and `/edit`).

## 2. Create the Apps Script project

1. Go to https://script.google.com and create a new project.
2. Replace the contents of `Code.gs` with this repo's `apps-script/Code.gs`.
   Check Project Settings → time zone matches your phone's time zone (this
   governs how read dates are formatted); it defaults to your Google Account
   time zone.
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

## 4. Build and install the fork

Requires an Android SDK (Android Studio installs one).

```
gradlew.bat :app:assembleDebug
```

Install the universal APK from `app/build/outputs/apk/debug/` on the phone
(per-ABI APKs are also produced).

## 5. Connect the tracker

In the app: Settings → Tracking → **GoogleDoc** → Log in.

- Username field: the `/exec` URL from step 3.
- Password field: the `SECRET` value.

A successful login also enrolls the existing library in the background
(one progress update per manga).

## 6. Pilot checks

1. Read the last page of a chapter of a manga that is in the pilot copy.
   The copy's entry should show the new chapter number and today's date,
   with rating, quotes and `First read ...` untouched.
2. Mark an earlier chapter as read from the manga screen (reread). The
   entry should append `, Reread <today>` to its date segment.
3. Read a chapter of a manga that is **not** in the copy. A new one-line
   entry should appear at the very bottom of the document (in the WIP dump).
4. Go offline, read another chapter, come back online. The queued update
   should arrive with the date it was actually read, not the sync date.

## Updating the script afterwards (clasp)

Once the first deployment exists, updates automate with
[clasp](https://github.com/google/clasp) instead of pasting code in the
editor:

1. In this `apps-script/` directory: `npm install`
2. Copy `.clasp.json.example` to `.clasp.json` and set `scriptId` (Project
   Settings in the Apps Script editor shows the Script ID).
3. `npm run login` once (browser OAuth as the script owner).
4. `npm run deploy` — pushes `Code.gs` + `appsscript.json` and deploys.
   `appsscript.json` pins the web app to execute-as-me / anyone-anonymous,
   so deployments created this way need no dashboard configuration.
5. Confirm in Manage deployments that the `/exec` URL is unchanged; the
   app only ever needs that one URL.

Script Properties (`DOC_ID`, `SECRET`) are not managed by clasp and stay
as set in step 2 — changing `DOC_ID` there is how pilot switches to live.

## 7. Go live

1. Script properties: set `DOC_ID` to the original Doc's ID
   (`1uC91Ps93-h_RswoLPMTC5RVljnrRB_zgloVax5_m-W8`).
2. No app change needed. To update script code later: create a new version
   and edit the existing deployment to point at it (same URL).
