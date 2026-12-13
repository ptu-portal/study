# PTU Portal: installing on a second PC

The portal has three parts. Only the first one is on your PC:

| Part | Where it lives | What you do |
|---|---|---|
| The website you open in the browser | This PC (`INSTALL.bat` starts it) and, for everyone else, https://ptu-portal.github.io/study/ | Nothing more after setup |
| The database (students, timetable, attendance, logins, e-mail alerts) | Supabase (free) | Run the SQL files once (step 2) |
| E-mails when a lesson moves | Inside the database, sent through Brevo (free) | Paste one key (step 6) |

Nothing here costs money. Everything is in this folder; you do not need to be a programmer.

## 1. Install on the new PC (Windows, about 5 minutes)

1. Unzip the package to a folder you keep, for example `C:\PTU-Portal` (not inside "Downloads" or "Temp").
2. Double-click **INSTALL.bat**.
   - If Node.js is missing it is installed for you (Windows asks permission once). If that fails, install the **LTS** version from nodejs.org with all default options and double-click INSTALL.bat again.
   - It asks for the Supabase address and the publishable key. They are already filled in for the live PTU database: **press Enter** for both. Press Enter for the secret key too unless you want to create the admin login from this PC (step 3).
   - It checks the database and tells you in plain words what is missing.
3. The portal opens at http://localhost:8080. Next time, double-click **START-PORTAL.bat**.

Mac or Linux: install Node.js 20+, then run `./install.sh` and later `./start-portal.sh`.

> The local website uses the same live database as https://ptu-portal.github.io/study/. Whatever you change here, everybody sees.

## 2. The database (Supabase): which SQL to run

Open your project at supabase.com, then **SQL Editor, New query**, paste the whole file, click **Run**. Run the whole file each time (do not select part of it). All files are safe to run twice.

**First, find out what you already have.** Paste `sql/00_check-updates.sql` and Run. It shows one line per file: DONE or NOT RUN. It only reads, it changes nothing.

| Situation | What to run |
|---|---|
| Brand-new empty Supabase project | `sql/01_FRESH_INSTALL_schema.sql` only. It already contains updates 2 to 7. Then in **Project Settings, Data API, Exposed schemas** add `portal` and save. |
| The existing PTU project | Only the lines that say NOT RUN, in this order: `sql/upgrades/update-2.sql`, `update-3.sql`, `update-4.sql`, `update-5.sql`, `update-6.sql`, `update-7.sql`, `update-8.sql` (only if you send alerts from your work mailbox) |

What each update is for: **2** security fix, teachers adding a group, admin tools. **3** moving lessons. **4** extra lessons and the change list for all teachers. **5** editable sign-in page. **6** fixes saving the sign-in page. **7** Student ID logins and e-mail alerts.

Run `sql/00_check-updates.sql` again at the end: all 7 lines should say DONE. The installer (INSTALL.bat) also re-checks this for you.

## 3. The first administrator

Skip this if you already sign in as `admin` on the live site.

Either run this in the SQL Editor (choose your own password):

```sql
select portal.admin_upsert_login('admin', 'choose-a-strong-password', 'admin', null, null, 'Academic Administration');
```

or put the Supabase secret key (Project Settings, API keys, **secret**) into `.env` as `SUPABASE_SERVICE_ROLE_KEY=...` and run `node tools/create-admin.mjs`. It prints the password and saves it in `private/ADMIN-LOGIN.txt`.

## 4. Load the data (a new, empty database only)

The live PTU database already has all of this. For a new database, sign in as admin and open **Admin, Excel & data**:

1. Upload `data-source/timetable.xlsx` (or `timetable.json`), check the preview, **Apply**.
2. Upload `data-source/attendance.xlsx`, check the preview, **Apply**. This creates the students and teachers and downloads a CSV with their new usernames and passwords.
3. Open **Admin, People, Student IDs** and upload `data-source/students.xlsx` (step 5).

(The attendance file in this package is the sample/test copy. Replace it with the real tracker when you have it.)

## 5. Students log in with their Student ID

Students sign in with the university **Student ID**, for example `U000132` (capital letters do not matter). Teachers keep `a.asrorov`-style logins. Passwords did not change.

- **Already running (live database):** Admin, People, **Student IDs**, upload `data-source/students.xlsx`. The portal matches every person by name (it shows spelling differences for you to check), saves the Student ID and e-mail address, and renames the logins. 207 of the 209 students in the register are in the university list; the other two are shown so you can fix them (one is a duplicate record of a student in group 404, one is a withdrawn student).
- **New database:** the same page does it after step 4. People added later get their Student ID by uploading an updated student list again.
- `private/PTU_Portal_logins_PRIVATE_v2.csv` is the full login list with the new usernames (the "Old username" column shows what changed). Keep it private.

## 6. E-mail alerts when a lesson is moved

When a teacher or admin moves a lesson (or puts it back), the database e-mails the students of that group, the teachers of that lesson and group, optionally every teacher, and any extra address you add (for example the Academic Office). Each person gets their own copy and cannot see anyone else's address.

**Service:** Brevo, free plan. Limit: **300 e-mails per day**, no card needed. One moved lesson for a group of 25 students plus 20 teachers is about 45 e-mails, so roughly six moves a day fit; if you expect more, switch off "Every teacher" first.

Setup, about 10 minutes, once:

1. Run `update-7.sql` (step 2).
2. Create a free account at **brevo.com**.
3. In Brevo: **Senders, domains and dedicated IPs, Senders, Add a sender**. Use the address the e-mails should come from and confirm the e-mail Brevo sends to it.
4. In Brevo: **SMTP and API, API keys, Generate a new API key**. Copy the key (it starts with `xkeysib-`).
5. In the portal: **Admin, Settings, E-mail alerts**. Paste the key, type the sender address, choose who gets e-mails, tick **Send e-mails when a lesson is moved**, **Save**.
6. Type your own address under **Try it** and click **Send a test e-mail**. It should arrive within a minute and show as "sent" in the list.

Where the addresses come from: students from the university list (step 5), teachers from **Admin, People, Teachers, Edit, E-mail**. The API key is stored only in the database and can never be read back through the website.

If an e-mail does not arrive, look at the **Latest e-mails** list on that page: "failed" shows the reason. Common causes: the sender address is not confirmed in Brevo, the key was copied with a space, or the daily limit was reached.

## 7. Optional: OneDrive two-way sync

Described in `README.md` (section 4). It runs on GitHub every 15 minutes and does not need this PC.

## 8. Optional: publish your own copy of the website

The live site is built by GitHub Actions from the repository `ptu-portal/study` every time code is pushed. You do not need to do anything for the live site. To run the same on another GitHub account: create a repository, push this folder (the `.gitignore` keeps `data-source/`, `private/` and `.env` out), then in the repository **Settings, Pages, Source: GitHub Actions**.

## Keep this folder private

This package contains student names, university e-mail addresses and passwords (`data-source/`, `private/`). Do not upload it to GitHub, send it by e-mail or share it in a chat. Delete it from a PC that is not yours.

## Troubleshooting

| Message | What to do |
|---|---|
| "The portal schema is not exposed" | Supabase, Project Settings, Data API, Exposed schemas: add `portal`, Save |
| "The database is empty" | Run `01_FRESH_INSTALL_schema.sql` (step 2) |
| "Run these in the Supabase SQL Editor ..." | Run the files it lists, in order |
| "permission denied for function ..." | Run `update-6.sql`, then `update-7.sql` |
| Sign-in says wrong username or password | Use the Student ID (`U000132`), not the old group-number login; check `PTU_Portal_logins_PRIVATE_v2.csv` |
| The page stays blank | Press Ctrl+F5. Make sure the black window of START-PORTAL.bat is still open |
| Port 8080 already used | Put `PORT=8090` in `.env` and start again |

## Send alerts from your own Microsoft 365 work mailbox (no DNS or IT needed)

1. Run `update-8.sql` in Supabase.
2. Complete the OneDrive connection (README: Entra app registration, secrets `MS_CLIENT_ID` and `SUPABASE_SERVICE_KEY`). Add the delegated permission **Mail.Send** to the app.
3. GitHub → Settings → Secrets and variables → Actions → Variables: `MS_SCOPES` = `offline_access Files.ReadWrite.All Mail.Send`, `MS_MAIL_ENABLED` = `true`.
4. Run the **OneDrive login** workflow and sign in with your work account.
5. Admin → Settings → E-mail alerts: choose "My Microsoft 365 work mailbox", switch on, save, send a test. Mail leaves within 5 minutes, sent as you.

If your tenant blocks the consent, IT must approve the app once. There is no way around that.
