# PTU Portal: timetable & attendance

A mobile-friendly website for Pharmaceutical Technical University.

- **Students** sign in and see only **their own group's timetable** and **their own attendance**: totals and flags per module, every single lesson (date, time, teacher, room, present / authorised / unauthorised / not recorded / upcoming), and a month-by-month breakdown.
- **Teachers** see **their own teaching timetable**, only the **groups they teach** and the attendance of **their students**, and **take attendance live** on a phone (P / AA / UA, "mark everyone present", cancel a lesson). Covering another class? **Attendance → Add a group** lets them pick that subject and take its attendance; they can remove it again later.
- **Academic Administration** has an **Admin panel** that sees and controls everything:
  - upload the attendance tracker (.xlsx) or a new timetable (.xlsx export or timetable builder .json), preview what changes, then apply;
  - edit the timetable directly (move, change, add or delete one lesson or a whole weekly series; add subjects and colours);
  - add, edit and remove groups, students, teachers and modules, and choose which teacher records which module;
  - select many students, teachers or logins at once to move them to another group, change status, set new passwords or delete them;
  - replace a teacher with another (all their registers, groups and lessons move across);
  - create logins, rename them, change a login's role (e.g. make a teacher an administrator), add more administrators;
  - change the warning / at-risk / meeting thresholds and the Excel ↔ timetable mapping;
  - download the whole attendance register as Excel; see an activity log of every import, sync and change.
- **Every lesson shows its time, room and teacher**, for everyone; tap a lesson for full details.
- **Moving a lesson**: the lesson's teacher or an administrator taps **Move lesson**, picks a day (the same day or another), then one of the start times when the group, the teacher and a room are all free, then a free room (the same room is offered first). Students see the change on their home screen ("Timetable changes") and on the lesson itself, with an optional message. **Put it back** undoes the move.
- **Two-way OneDrive sync**: every 15 minutes, marks entered on the website are written into the Excel tracker on OneDrive, and changes typed in Excel come back to the website. A new timetable file saved on OneDrive updates the website too.
- Everyone can change their own password.

## Everything is free

| Part | Service | Cost |
|---|---|---|
| Website | GitHub Pages (public repository) | Free |
| Database and logins | Supabase free plan (500 MB database, 50,000 monthly users) | Free |
| OneDrive sync every 15 min, daily keep-alive | GitHub Actions (unlimited minutes on public repositories) | Free |
| Access to OneDrive | Microsoft Entra app registration in PTU's Microsoft 365 | Free |

Two free-plan rules are handled automatically by `.github/workflows/keepalive.yml`: Supabase pauses a free project after a week without use (the job pings it every day), and GitHub pauses scheduled jobs after 60 days without commits (the job switches them back on).

The repository can be public safely: it contains **no personal data and no passwords**. Students, marks and logins live only in the database, protected by row-level security (`supabase/schema.sql`): the database itself refuses to give a student anyone else's data, and only lets a teacher change marks for modules they teach.

## Setting up (about 30 minutes, once)

### 1. Database (Supabase)

1. Create a free project at [supabase.com](https://supabase.com) (region: Frankfurt is closest to Tashkent).
2. **SQL Editor → New query**: paste all of `supabase/schema.sql`, press **Run**.
3. In a new query, create the first administrator (choose your own password):
   ```sql
   select portal.admin_upsert_login('admin', 'choose-a-strong-password', 'admin', null, null, 'Academic Administration');
   ```
4. **Project Settings → Data API → Exposed schemas**: add `portal`, save.
5. **Authentication → Sign In / Providers → Email**: turn **off** "Allow new users to sign up" and "Confirm email". (Logins are created only from the Admin panel.)
6. **Project Settings → API keys**: note the **Project URL**, the **anon / publishable** key (safe to publish) and the **service_role / secret** key (secret, only for the OneDrive sync).

Already set up before these updates? Run each file in `supabase/migrations/` once, in order, in the SQL Editor: `002_…` (important security fix, teacher "Add a group", admin tools) , `003_move_lessons.sql` (moving lessons), `004_lessons_added_on_website.sql` (registers for extra or moved lessons; every teacher sees all timetable changes) `005_site_content.sql` (Admin > Settings > Sign-in page), `006_fix_site_content_permissions.sql` and `007_student_ids_and_email_alerts.sql` (Student ID logins, e-mail alerts). `schema.sql` already includes them for new projects.

### 2. Website (GitHub Pages)

1. In the GitHub repository: **Settings → Pages → Source: GitHub Actions**.
2. The Project URL and publishable key of PTU's Supabase project are already filled in as defaults in `.github/workflows/`. To use a different project, add the repository variables `SUPABASE_URL` and `SUPABASE_ANON_KEY` (**Settings → Secrets and variables → Actions → Variables**).
3. **Actions → Deploy to GitHub Pages → Run workflow** (it also runs on every push). The site appears at `https://<github-user>.github.io/<repo>/`.

### 3. Load the data

1. Open the site, sign in as `admin`, go to **Admin → Excel & OneDrive**.
2. Upload the **timetable** (.xlsx export or .json), check the preview, press **Apply**.
3. Upload the **attendance tracker** (.xlsx), check the preview, press **Apply**. Logins are created for every active student and every teacher, and a CSV with their usernames and passwords downloads. Give these out; people can change their password under **Profile**.

Usernames: students `<group>-<number>` (e.g. `308-01`), teachers `<first initial>.<surname>` (e.g. `n.eshbekova`).

### 4. OneDrive sync (PTU Microsoft 365 account)

1. Sign in to [entra.microsoft.com](https://entra.microsoft.com) with your PTU account → **App registrations → New registration**.
   - Name: `PTU Portal sync`. Supported account types: **Accounts in this organizational directory only**. No redirect URI. **Register**.
   - Copy the **Application (client) ID** and the **Directory (tenant) ID** from the overview page.
   - **Authentication → Advanced settings → Allow public client flows: Yes** → Save.
   - **API permissions → Add a permission → Microsoft Graph → Delegated**: `Files.ReadWrite.All` and `offline_access` → Add.
   - If PTU's IT doesn't let staff approve apps themselves, ask IT to press **Grant admin consent** on this page (one click).
   If you can't open App registrations at all, ask IT to create it with the settings above and send you the two IDs.
2. In OneDrive, open the attendance tracker → **Share → Copy link** (people in PTU). Do the same for the timetable file if you also want it synced.
3. In GitHub, **Settings → Secrets and variables → Actions**:
   - **Secrets**: `SUPABASE_SERVICE_KEY` = service_role key, `MS_CLIENT_ID` = Application (client) ID
   - **Variables**: `MS_TENANT` = Directory (tenant) ID, `ATTENDANCE_FILE` = the attendance link, `TIMETABLE_FILE` = the timetable link (optional)
4. **Actions → OneDrive login → Run workflow**. Open the running job: its log says *"open https://microsoft.com/devicelogin and enter the code XXXX"*. Do that and sign in with the PTU account that can edit the files.
5. Add the variable `ONEDRIVE_SYNC_ENABLED` = `true`. The sync now runs every 15 minutes (or press **Run workflow** on **OneDrive sync** to run it now). The Admin panel shows when it last ran.

How the two-way sync decides:
- A mark typed in Excel fills an empty mark on the website, and changes a mark that came from Excel.
- A mark entered on the website is written into the Excel cell at the next sync. If the same cell also changed in Excel in those 15 minutes, the website's mark wins (it is the newer, deliberate entry).
- Clearing a cell in Excel removes the mark from the website; clearing a mark on the website clears the cell.
- Only the mark cells and lesson-status cells are written, cell by cell, so the workbook's formulas, Summary sheet and charts stay intact.
- New students or modules added in Excel appear on the website; new logins for them are listed on the Admin overview for download.
- When the timetable file changes, the timetable on the website is replaced, except lessons the admin edited by hand.

The Microsoft sign-in stays valid as long as the sync keeps running (it renews itself). If it ever stops (password change, 90 days without running), run **OneDrive login** again.

## Attendance rules

They follow the tracker's Settings sheet and can be changed in **Admin → Settings**: percentages use all planned module hours (cancelled lessons removed); blanks are never counted as absences; **WARNING** = unauthorised absence > 10%, **AT RISK** = absence > 20%, **MEETING** = absence ≥ 50%. These were checked against the workbook's own Summary sheet (all 522 flags match).

Every change to a mark is kept in an audit table (`portal.marks_log`: who, when, old → new), visible under **Admin → Activity**.

## Design

Design skills are installed in `.claude/skills/` (Anthropic's frontend-design, accessibility-review, ux-copy, design-critique and design-system, Apache 2.0), so every Claude Code session on this repository uses them.

The interface follows Anthropic's frontend-design, UX-copy and accessibility-review guidelines: one highly legible typeface (Atkinson Hyperlegible Next, designed for low-vision readers; bundled, OFL licence), 44px touch targets, visible keyboard focus, sentence-case labels, plain wording ("On track", "Meeting needed"), reduced motion respected, light and dark mode. Every home screen opens with the one thing people need most: the lesson happening now or next, with the room in large type.

## Testing

`tests/fake_supabase.py` is a local stand-in for Supabase that runs every request against a local Postgres as the signed-in user, so the real security policies are exercised; `tests/fake_graph.py` stands in for Microsoft Graph. `tests/rls_test.py` checks the security rules directly (students only see their own data and can't write marks, teachers only their subjects, anonymous visitors nothing). They were used to test: students only see their own rows, teachers can only write marks for their modules, anonymous visitors see nothing; taking attendance, uploads and imports, timetable edits, password resets and the Excel export in the browser; and the two-way sync (website mark → Excel cell, Excel edit → website, clears both ways).

## Static mode (no database)

Without `SUPABASE_URL` the site can still run fully static: `build/build_data.py` builds one AES-256-GCM encrypted bundle per account from the spreadsheets. This is read-only (no live attendance, no admin panel), and kept only as a fallback.

## Project layout

```
supabase/schema.sql        database tables, security policies, login functions
site/                      the website (published to GitHub Pages)
  assets/app.js            screens for students, teachers, admins
  assets/admin.js          admin panel
  assets/live.js           database access
  assets/importers.js      reads the Excel / JSON files (shared with the sync job)
  assets/sync.js           compares and applies imports (shared with the sync job)
sync/                      OneDrive two-way sync (runs in GitHub Actions)
.github/workflows/         deploy site, OneDrive sync, OneDrive login, keep-alive
build/                     static-mode builder and mapping config
tests/                     local Supabase and Microsoft Graph stand-ins
```


## Installing on another PC

See `docs/INSTALL-2ND-PC.md` (Windows: double-click `INSTALL.bat`). `tools/make-package.sh` builds the installation zip.
