# Moving BGD MART to the new BGDX

New app: **https://bgdx-bgdmart.web.app** · Android APK: `android/app/build/outputs/apk/debug/app-debug.apk`

The old app keeps working the whole time. Edits from the old app, the new app and the sheet all reach each other, so people can switch one by one.

Secrets mentioned below are in `app/.secrets.env` (git-ignored, never commit it).

## 1. Turn on push for the new app (once, ~1 min)
From `E:\BGDX\app` in a normal terminal:
```
node tools/set-fcm-key.mjs
```
It creates a Firebase server key and stores it in Supabase. Last line: `Done: Supabase can now send push notifications`.

## 2. Connect the sheet (once, ~3 min)
1. Apps Script editor: replace everything with `backend/Code.gs`, save.
2. Project Settings → Script properties → add `SYNC_SECRET` = the `SHEET_SYNC_SECRET` value from `app/.secrets.env`.
3. **Deploy → Manage deployments → ✏️ on the `…gmxIRrg` one → Version: New version → Deploy.** (Not "New deployment".)
4. Open the `/exec` URL: it must say `"version":"2.0 (supabase sheet sync)"`.
5. In the editor, select **setupSync** → **Run**, and allow the permissions. The log should say:
   `Connected to BGDX workspace "BGD MART"` … `Reconcile: N sheet rows sent` … `Sync is on`.
   That run imports every task and the owner list into the new app.

## 3. Your account
Sign in at the new app: username `nafis`, password = `NAFIS_INITIAL_PASSWORD` in `app/.secrets.env`.
Then **Account → Change password**.

## 4. Team accounts
**Account → Manage people → Add a person**. For each person:
- **Name on tasks** must match their name in the sheet's Ownership column (the box suggests names).
- Pick a username, tap **Generate** for a password, choose Member or Admin, **Create account**.
- Send them the username and password shown in the green box.

## 5. Each person switches
- **iPhone:** open https://bgdx-bgdmart.web.app in Safari → Share → **Add to Home Screen** → open it from the new icon → sign in → **Account → Turn on notifications**. In the old app: turn notifications off, then delete the old icon.
- **Android:** install the new APK (it updates the old app in place) → sign in → **Account → Turn on notifications**.

## 6. After everyone has switched
- Apps Script editor: run **retireOldReminder** (stops the old 9:00 reminder; the new app sends its own).
- Turn off GitHub Pages for the repo.
- When you're ready, make the sheet read-only (edits only in the app): ask Claude, or run
  `node -e` with `rpc/admin_sheet_mode` → `read_only` (see `supabase/migrations/…_admin_helpers.sql`).

## Good to know
- Edit anywhere: app ⇄ sheet changes appear within seconds; a full check runs every 10 minutes.
- Newest edit wins when two people change the same task.
- Deleting a row in the sheet does not delete the task: the 10-minute check puts it back. Set its Status to Closed instead.
- Tests: `npm run test:db` (database security, accounts, sheet sync, push pipeline, Code.gs bridge).
