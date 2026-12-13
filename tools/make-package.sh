#!/usr/bin/env bash
# Builds the installation package (a zip) for another PC. Run from the repository folder after committing:
#   tools/make-package.sh /path/to/PTU-Portal-Setup.zip [/path/to/logins_v2.csv]
# The zip contains private data (data-source/, the login list): never commit or publish it.
set -euo pipefail
OUT="${1:?usage: tools/make-package.sh OUTPUT.zip [logins.csv]}"; LOGINS="${2:-}"
cd "$(git rev-parse --show-toplevel)"
STAGE="$(mktemp -d)/PTU-Portal-Setup"; mkdir -p "$STAGE"
git archive HEAD | tar -x -C "$STAGE"
rm -rf "$STAGE/tests/__pycache__" "$STAGE/.claude"
[ -d node_modules ] && cp -r node_modules "$STAGE/node_modules"
if [ -d data-source ]; then mkdir -p "$STAGE/data-source"; cp data-source/*.xlsx data-source/*.json "$STAGE/data-source/" 2>/dev/null || true; fi
mkdir -p "$STAGE/private" "$STAGE/sql/upgrades"
[ -n "$LOGINS" ] && cp "$LOGINS" "$STAGE/private/PTU_Portal_logins_PRIVATE_v2.csv"
cp supabase/schema.sql "$STAGE/sql/01_FRESH_INSTALL_schema.sql"
for n in 2 3 4 5 6 7 8; do cp supabase/migrations/00${n}_*.sql "$STAGE/sql/upgrades/update-${n}.sql"; done
cat > "$STAGE/sql/00_check-updates.sql" <<'SQL'
-- Shows which SQL files have already been run. It only reads; it changes nothing.
select * from (
  select 1 as n, 'schema.sql (base setup)' as file, case when to_regclass('portal.lessons') is not null then 'DONE' else 'NOT RUN' end as status
  union all select 2, 'update-2.sql (security fix, Add a group, admin tools)', case when to_regproc('portal.teacher_add_module') is not null then 'DONE' else 'NOT RUN' end
  union all select 3, 'update-3.sql (move lessons)', case when to_regproc('portal.move_lesson') is not null then 'DONE' else 'NOT RUN' end
  union all select 4, 'update-4.sql (extra lessons, all teachers see changes)', case when to_regproc('portal.staff_lesson_changes') is not null then 'DONE' else 'NOT RUN' end
  union all select 5, 'update-5.sql (edit the sign-in page)', case when to_regproc('portal.set_site_content') is not null then 'DONE' else 'NOT RUN' end
  union all select 6, 'update-6.sql (fixes saving the sign-in page)', case when to_regproc('portal.set_site_content') is not null and has_function_privilege('authenticated','portal.set_site_content(jsonb)','execute') then 'DONE' else 'NOT RUN' end
  union all select 7, 'update-7.sql (Student ID logins, e-mail alerts)', case when to_regclass('portal.mail_settings') is not null then 'DONE' else 'NOT RUN' end
  union all select 8, 'update-8.sql (send alerts from your work mailbox)', case when to_regclass('portal.mail_outbox') is not null then 'DONE' else 'NOT RUN' end
) t order by n;
SQL
cat > "$STAGE/START-HERE.txt" <<'TXT'
PTU PORTAL - INSTALLATION PACKAGE
=================================
1. Unzip this folder somewhere permanent (for example C:\PTU-Portal).
2. Double-click  INSTALL.bat   (Mac/Linux: ./install.sh).
   Press Enter at every question to keep the PTU defaults.
3. Follow the lines it prints. The full guide is docs\INSTALL-2ND-PC.md
   - Database SQL files: sql\   (run sql\00_check-updates.sql first)
   - Student ID logins and the new login list: docs\INSTALL-2ND-PC.md, step 5
   - E-mail alerts when a lesson moves (Brevo, free): step 6
Next time: double-click START-PORTAL.bat (opens http://localhost:8080).

This folder contains student data and passwords. Keep it private.
TXT
( cd "$(dirname "$STAGE")" && rm -f "$OUT" && zip -qr "$OUT" PTU-Portal-Setup )
echo "Built $OUT ($(du -h "$OUT" | cut -f1))"
