# Import plan: missing x10 databases

> **Status (2026-12-26 UTC): completed.** This document keeps the pre-import
> plan and runbook below. See [Import record (2026-12-26 UTC)](#import-record-2026-12-26-utc)
> for the completed production state, deviations, and limits.

This plan was prepared to import the five x10 databases that were not on the VPS
before the completed import (the table shows the pre-import baseline):

| x10 database | Tables on x10 (last audit) | VPS before import |
| --- | ---: | --- |
| `fiatgodx_fiatlord` | 6 | missing |
| `fiatgodx_lovewebconnection` | 4 | missing |
| `fiatgodx_toolkit` | 4 | missing |
| `fiatgodx_zipchain` | 6 | missing; ZipChain uses `chain.json` |
| `fiatgodx_web9999` | 11 | exists with 2 coin tables only |

Do **not** import x10 `fiatgodx_scan`. The VPS scan database is already active and newer.

VPS facts checked on 2026-12-25:

- MariaDB `10.11.19`, server charset `utf8mb4`, collation `utf8mb4_general_ci`.
- The PHP site connects as `loveriver_web@127.0.0.1` and `loveriver_web@localhost`.
  It has `ALL PRIVILEGES` on `fiatgodx_scan` and `fiatgodx_web9999` only.
- `/api/web9999/` probes `fiatgodx_fiatlord`, `fiatgodx_lovewebconnection`,
  `fiatgodx_toolkit`, `fiatgodx_web9999`, and the explorer database using that
  `loveriver_web` account. It reads ZipChain through `zipchain-db.php`, which does
  not exist on the VPS yet.
- The VPS ZipChain file store is `/var/www/loveriver-api/zipchain/data/chain.json`.
  At the last audit it had 144 blocks (height 143), while x10 `fiatgodx_zipchain`
  reported 143 blocks (height 142). Recheck before enabling the MySQL store.
- `fiatgodx_web9999` already has fresh `web9999_coins` and `web9999_coin_readings`
  (17 rows at the last audit). Keep those tables.
- x10 automation also names these extra `web9999_*` tables in source:
  `web9999_deploys`, `web9999_agent_log`, and `web9999_ai_log`. Treat every
  non-coin table in the dump as an extra table to import.

Run the VPS commands below as **root** on `93.127.143.110` (`sudo -i` first).
Keep every dump and backup directory at mode `700`, and every dump file at mode `600`.

## 1. Export the five databases from x10

Create a private client option file on the machine that can reach the x10 database.
Do not put the password in a command line or in this repository.

```ini
# ~/.x10-db.cnf   (chmod 600)
[client]
host=X10_DB_HOST
port=3306
user=X10_DB_USER
password=X10_DB_PASSWORD
```

Use a local dump directory outside the web root. Prefer `mariadb-dump` and
`mariadb`; fall back to `mysqldump` and `mysql` if those are the names on x10.

```sh
chmod 600 "$HOME/.x10-db.cnf"
mkdir -m 700 -p "$HOME/x10-dumps"
DUMP=mariadb-dump
MYSQL=mariadb
command -v "$DUMP" >/dev/null 2>&1 || DUMP=mysqldump
command -v "$MYSQL" >/dev/null 2>&1 || MYSQL=mysql

for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  "$DUMP" --defaults-extra-file="$HOME/.x10-db.cnf" \
    --single-transaction --quick --routines --triggers --events --hex-blob \
    --default-character-set=utf8mb4 \
    "fiatgodx_${db}" > "$HOME/x10-dumps/fiatgodx_${db}.sql" || exit 1
done
```

If x10 refuses `--events` or `--routines` because the account lacks privileges,
leave those options out; the table data and structure are what matter here.

Make a table and row-count baseline on x10 before importing:

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  for t in $("$MYSQL" --defaults-extra-file="$HOME/.x10-db.cnf" -N -e \
      "SELECT table_name FROM information_schema.tables WHERE table_schema='fiatgodx_${db}' ORDER BY table_name"); do
    n=$("$MYSQL" --defaults-extra-file="$HOME/.x10-db.cnf" -N -e \
      "SELECT COUNT(*) FROM \`fiatgodx_${db}\`.\`$t\`")
    printf 'fiatgodx_%s\t%s\t%s\n' "$db" "$t" "$n"
  done
done | tee "$HOME/x10-dumps/x10-row-counts.tsv"
```

Check the baseline before uploading:

```sh
awk -F '\t' '{count[$1]++} END {for (d in count) print d, count[d]}' "$HOME/x10-dumps/x10-row-counts.tsv" | sort
```

Expected table counts: `fiatlord=6`, `lovewebconnection=4`, `toolkit=4`,
`zipchain=6`, `web9999=11`.

Upload the dump directory to a private VPS backup path. Use the normal SSH login
for `administrator@93.127.143.110`; do not use a public web directory.

```sh
STAMP=$(date +%Y%m%d-%H%M%S)
ssh administrator@93.127.143.110 "mkdir -m 700 -p /home/administrator/backups/x10-import-$STAMP"
scp "$HOME/x10-dumps/"fiatgodx_*.sql "$HOME/x10-dumps/x10-row-counts.tsv" \
  "administrator@93.127.143.110:/home/administrator/backups/x10-import-$STAMP/"
```

On the VPS, verify the uploaded files and lock permissions:

```sh
export IMPORT=/home/administrator/backups/x10-import-REPLACE_WITH_STAMP
chmod 700 "$IMPORT"
chmod 600 "$IMPORT"/*.sql "$IMPORT"/*.tsv
sha256sum "$IMPORT"/* > "$IMPORT/SHA256SUMS"
```

If a dump contains `CREATE DATABASE` or `USE` header lines, inspect them first:

```sh
grep -nE '^(CREATE DATABASE|USE )' "$IMPORT"/fiatgodx_*.sql || true
```

Export without those lines where possible. If they are present, remove only the
header lines before import (check the `grep` output first):

```sh
sed -i -E '/^(CREATE DATABASE|USE )/d' "$IMPORT"/fiatgodx_*.sql
```

## 2. Back up the VPS before changing anything

```sh
export PRE=/home/administrator/backups/pre-x10-import-$(date +%Y%m%d-%H%M%S)
install -d -m 700 "$PRE"

# Current web9999 data, including the fresh coin tables.
mariadb-dump --single-transaction --quick --routines --triggers --events \
  --hex-blob --default-character-set=utf8mb4 fiatgodx_web9999 \
  | gzip > "$PRE/fiatgodx_web9999-pre.sql.gz"

# Files that control ZipChain and the web9999 API.
install -m 600 /var/www/loveriver-api/zipchain/data/chain.json "$PRE/chain.json"
install -m 600 /var/www/loveriver-api/site/scan/config.php "$PRE/scan-config.php"
cp -a /etc/nginx/snippets/web9999-app.conf "$PRE/web9999-app.conf"

# Record the baseline health.
date -u
curl -s -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/web9999/ > "$PRE/web9999-api-before.json"
curl -s -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/zipchain/info > "$PRE/zipchain-info-before.json"
```

Do not continue if any backup command fails.

## 3. Import every dump into a staging database

Staging names end in `_import`. Never import directly into a production name first.

```sh
set -euo pipefail

for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  dump="$IMPORT/fiatgodx_${db}.sql"
  stage="fiatgodx_${db}_import"
  [ -f "$dump" ] || { echo "missing $dump"; exit 1; }

  mysql -e "DROP DATABASE IF EXISTS \`$stage\`; CREATE DATABASE \`$stage\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;"
  echo "loading $dump -> $stage"
  mysql --default-character-set=utf8mb4 "$stage" < "$dump"
done
```

If the upload is compressed, decompress first or load with
`gzip -dc "$dump.gz" | mysql --default-character-set=utf8mb4 "$stage"`.

Inspect each staging database before promoting it:

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  stage="fiatgodx_${db}_import"
  echo "== $stage =="
  mysql -NBe "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$stage'"
  for t in $(mysql -NBe "SELECT table_name FROM information_schema.tables WHERE table_schema='$stage' ORDER BY table_name"); do
    n=$(mysql -NBe "SELECT COUNT(*) FROM \`$stage\`.\`$t\`")
    printf '  %-40s %s\n' "$t" "$n"
  done
done
```

Stop if a staging table count differs from the x10 baseline (`6, 4, 4, 6, 11`).
Compare the printed row counts with `$IMPORT/x10-row-counts.tsv`. Do not promote a
database that failed to load or checks.

Optional table check for each staging database:

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  mysqlcheck --check "fiatgodx_${db}_import"
done
```

## 4. Promote the four new databases

Create each production database, refuse to overwrite a non-empty one, and copy the
staged tables/data into it.

```sh
set -euo pipefail

for db in fiatlord lovewebconnection toolkit zipchain; do
  prod="fiatgodx_${db}"
  stage="${prod}_import"
  mysql -e "CREATE DATABASE IF NOT EXISTS \`$prod\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;"
  n=$(mysql -NBe "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$prod'")
  if [ "$n" -ne 0 ]; then
    echo "REFUSE: $prod already has $n tables"; exit 1
  fi
  mariadb-dump --single-transaction --routines --triggers --events --hex-blob \
    --default-character-set=utf8mb4 "$stage" \
    | mysql --default-character-set=utf8mb4 "$prod"
  echo "promoted $prod"
done
```

If a dump contains view/routine/trigger `DEFINER` values that fail on the VPS,
check the error before continuing. Do not silently drop data or constraints.

## 5. Add only the extra tables to `fiatgodx_web9999`

Keep the VPS `web9999_coins` and `web9999_coin_readings` tables and their current
readings. Move every other table from the x10 staging database into production.
Before moving, record the list of extra tables for rollback.

```sh
set -euo pipefail

stage=fiatgodx_web9999_import
prod=fiatgodx_web9999

# Confirm the staging table count against the x10 baseline (11 at last audit).
ns=$(mysql -NBe "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$stage'")
echo "x10 web9999 staging tables: $ns (expected 11 at last audit)"
[ "$ns" -ge 3 ] || { echo "staging dump has too few tables"; exit 1; }

mysql -NBe "SELECT table_name FROM information_schema.tables WHERE table_schema='$stage' AND table_name NOT IN ('web9999_coins','web9999_coin_readings') ORDER BY table_name" \
  | tee "$PRE/web9999-extra-tables.txt"

while read -r t; do
  [ -n "$t" ] || continue
  exists=$(mysql -NBe "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$prod' AND table_name='$t'")
  if [ "$exists" -ne 0 ]; then
    echo "REFUSE: $prod.$t already exists"; exit 1
  fi
  mysql -e "RENAME TABLE \`$stage\`.\`$t\` TO \`$prod\`.\`$t\`"
  echo "moved $prod.$t"
done < "$PRE/web9999-extra-tables.txt"
```

The x10 copies of `web9999_coins` and `web9999_coin_readings` stay in the staging
database for audit until you drop it. Do not copy them over the VPS fresh rows.
Known extra names from x10 automation include `web9999_deploys`,
`web9999_agent_log`, and `web9999_ai_log`; the loop moves them if present, plus any
other non-coin tables in the dump.

## 6. Grant the site user access

`/api/web9999/` probes these databases with `loveriver_web`. Grant that user the
same `ALL PRIVILEGES` it already has on `fiatgodx_scan` and `fiatgodx_web9999`.

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  for host in localhost 127.0.0.1; do
    mysql -e "GRANT ALL PRIVILEGES ON \`fiatgodx_${db}\`.* TO 'loveriver_web'@'${host}';"
  done
done
mysql -e "FLUSH PRIVILEGES;"
```

If a future application should be read-only, grant `SELECT` instead. The current
site user already uses `ALL PRIVILEGES` on the other two databases.

## 7. ZipChain: import the tables, keep the newer chain state

The VPS currently stores ZipChain state in `chain.json`; x10 stored it in
`fiatgodx_zipchain.zipchain_state`. The VPS file was newer than the x10 row at the
last audit. Compare both before deciding whether to switch storage.

```sh
php -r '$d=json_decode(file_get_contents("/var/www/loveriver-api/zipchain/data/chain.json"), true); echo "file blocks: ".count($d["blocks"] ?? [])."\n";'
mysql -NBe "SELECT CONCAT('db blocks: ', JSON_LENGTH(payload, '\$.blocks')) FROM fiatgodx_zipchain.zipchain_state WHERE id=1;"
```

All six tables from `fiatgodx_zipchain` are now in the production database. Keep
the VPS file store active for now. Do not create `zipchain-db.php` yet. This keeps
`/api/zipchain/*` on the newer file and keeps the current `chain.json` backup job
valid.

### Optional: switch ZipChain to the MySQL store

Do this only after the import is verified and after the ZipChain backup job covers
the database. `/usr/local/bin/zipchain-state.sh` currently snapshots the file only;
anything mined after switching exists only in MySQL.

1. Back up the imported database and the current file.

```sh
mariadb-dump --single-transaction --quick --hex-blob \
  --default-character-set=utf8mb4 fiatgodx_zipchain \
  | gzip > "$PRE/fiatgodx_zipchain-pre-switch.sql.gz"
install -m 600 /var/www/loveriver-api/zipchain/data/chain.json "$PRE/chain.json.pre-switch"
```

2. Create the private config above the web root. It reuses the explorer credentials
   and changes only the database name.

```sh
cat > /var/www/loveriver-api/zipchain-db.php <<'PHP'
<?php
$scan = require '/var/www/loveriver-api/site/scan/config.php';
$db = $scan['db'];
return [
    'dsn' => sprintf('mysql:host=%s;port=%s;dbname=fiatgodx_zipchain;charset=utf8mb4', $db['host'], $db['port']),
    'user' => $db['user'],
    'password' => $db['password'],
];
PHP
chown root:www-data /var/www/loveriver-api/zipchain-db.php
chmod 640 /var/www/loveriver-api/zipchain-db.php
```

3. Set the config path for both PHP entry points. In
   `/etc/nginx/snippets/web9999-app.conf`, add this line to the `/api/zipchain/`
   location and to both `/api/web9999/` PHP locations:

```nginx
fastcgi_param ZIPCHAIN_DB_CONFIG /var/www/loveriver-api/zipchain-db.php;
```

Then test and reload nginx:

```sh
nginx -t && systemctl reload nginx
```

4. Before the first API write, replace the older x10 payload with the newer VPS
   file. If the database block count is already higher than the file, do not
   overwrite it; instead export the database payload to `chain.json` first and use
   that as the newer state.

```sh
sudo -u www-data php <<'PHP'
<?php
$config = require '/var/www/loveriver-api/zipchain-db.php';
$pdo = new PDO($config['dsn'], $config['user'], $config['password'], [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
]);
$raw = file_get_contents('/var/www/loveriver-api/zipchain/data/chain.json');
$state = json_decode($raw, true);
if (!is_array($state) || !isset($state['blocks']) || !is_array($state['blocks'])) {
    fwrite(STDERR, "bad chain.json\n");
    exit(1);
}
$stmt = $pdo->prepare('UPDATE zipchain_state SET payload = ? WHERE id = 1');
$stmt->execute([json_encode($state)]);
echo 'seeded DB state with ' . count($state['blocks']) . " blocks\n";
PHP
```

5. Call the API and compare heights. The height must match the file height or grow.

```sh
curl -s -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/zipchain/info
curl -s -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/web9999/
```

6. Before relying on the MySQL store, add a database snapshot to the ZipChain
   backup schedule, for example:

```sh
mariadb-dump --single-transaction --quick --hex-blob \
  --default-character-set=utf8mb4 fiatgodx_zipchain \
  | gzip > "/home/administrator/backups/zipchain-db-$(date +%Y%m%dT%H%M%S).sql.gz"
```

Test restoring that dump. If the backup job is not updated, remove
`/var/www/loveriver-api/zipchain-db.php` and the nginx parameter, then reload nginx
to return to the file store. Export the latest DB payload to `chain.json` first if
blocks were mined while MySQL was active.

## 8. Verify the import

Table counts must match the x10 baseline:

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  printf 'fiatgodx_%-22s %s tables\n' "$db" \
    "$(mysql -NBe "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='fiatgodx_${db}'")"
done
```

Expected: `fiatgodx_fiatlord` 6, `fiatgodx_lovewebconnection` 4,
`fiatgodx_toolkit` 4, `fiatgodx_zipchain` 6, `fiatgodx_web9999` 11.

Print the VPS row counts and compare them with `x10-row-counts.tsv` (skip the two
preserved coin tables):

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  for t in $(mysql -NBe "SELECT table_name FROM information_schema.tables WHERE table_schema='fiatgodx_${db}' ORDER BY table_name"); do
    if [ "$db:$t" = "web9999:web9999_coins" ] || [ "$db:$t" = "web9999:web9999_coin_readings" ]; then
      continue
    fi
    printf 'fiatgodx_%s\t%s\t%s\n' "$db" "$t" \
      "$(mysql -NBe "SELECT COUNT(*) FROM \`fiatgodx_${db}\`.\`$t\`")"
  done
done | tee "$PRE/vps-row-counts.tsv"
```

Check the live APIs and timers:

```sh
curl -s -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/web9999/ \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); [print(x["name"], x["reachable"], x.get("tables"), x.get("reason","")) for x in d["databases"]]'

curl -s -o /dev/null -w 'home %{http_code}\n' -H 'Host: fiatgod.x10.mx' http://127.0.0.1/
curl -s -o /dev/null -w 'coins %{http_code}\n' -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/web9999/coins
curl -s -H 'Host: fiatgod.x10.mx' http://127.0.0.1/api/zipchain/info
systemctl --failed --no-pager
```

Expected `/api/web9999/`: `fiatgodx_fiatlord`, `fiatgodx_lovewebconnection`,
`fiatgodx_toolkit`, and `fiatgodx_web9999` reachable with table counts 6, 4, 4, 11.
`fiatgodx_zipchain` reports reachable only if you enabled the MySQL config; while
the file store stays active it reports that `zipchain-db.php` is absent, which is
expected. Verify the ZipChain tables directly with the SQL query above. The coin
endpoint must still return its 17 rows, and no systemd unit should be failed.

After verification, drop the staging databases:

```sh
for db in fiatlord lovewebconnection toolkit zipchain web9999; do
  mysql -e "DROP DATABASE IF EXISTS \`fiatgodx_${db}_import\`;"
done
```

Keep `$PRE` and `$IMPORT` at mode `700` with files at `600`. Copy them off the VPS
if needed, then delete the raw dumps from the VPS according to your retention rule.

## 9. Rollback

- If an import fails while loading a staging database, drop that staging database.
  Production was not changed.
- If a problem appears after promoting the four new databases, drop them. They did
  not exist on the VPS before this import.

```sh
for db in fiatlord lovewebconnection toolkit zipchain; do
  mysql -e "DROP DATABASE IF EXISTS \`fiatgodx_${db}\`;"
done
```

- To remove the tables added to `fiatgodx_web9999` without disturbing fresh coin
  readings, drop only the recorded extra tables:

```sh
while read -r t; do
  [ -n "$t" ] && mysql -e "DROP TABLE IF EXISTS \`fiatgodx_web9999\`.\`$t\`;"
done < "$PRE/web9999-extra-tables.txt"
```

- If the whole `fiatgodx_web9999` state must return to the pre-import point, restore
  its backup. This also restores the coin rows to the backup time.

```sh
gzip -dc "$PRE/fiatgodx_web9999-pre.sql.gz" | mysql --default-character-set=utf8mb4 fiatgodx_web9999
```

- If ZipChain was switched to MySQL, remove `/var/www/loveriver-api/zipchain-db.php`
  and the `ZIPCHAIN_DB_CONFIG` nginx lines, reload nginx, and restore the file
  backup if needed. Export the DB payload to `chain.json` first if new blocks were
  mined while MySQL was active.
- Restore `/etc/nginx/snippets/web9999-app.conf` from `$PRE`, run `nginx -t`, and
  reload nginx. Re-run `/opt/loveriver-entangle/live-check.sh` and check
  `systemctl --failed` after any rollback.

## Security rules

- Never put database passwords in a command line, a chat message, or a commit.
  Use `~/.x10-db.cnf` with mode `600`, or an interactive password prompt.
- Keep dumps under `/home/administrator/backups/`, never under `/var/www/`.
- Dumps contain account and wallet data. Restrict them to root/administrator and
  delete them after the accepted backup is stored safely.
- Do not overwrite `fiatgodx_scan` or the two current `web9999` coin tables.
- Take a fresh backup before the optional ZipChain MySQL switch and verify that
  backup covers `zipchain_state` before relying on it.

## Import record (2026-12-26 UTC)

Production state after the import:

- `fiatgodx_fiatlord`: 6 tables; `cards` has 2 rows and `fiat_balances` has 1.
- `fiatgodx_lovewebconnection`: 4 tables; 810 accounts, 810 wallets, and 810
  account-wallet links. The dump names 810 wallets even though its
  `AUTO_INCREMENT` value is 1621.
- `fiatgodx_toolkit`: 4 tables; 1 chain connection, 1 source file, and 3 merged
  rows.
- `fiatgodx_web9999`: 11 tables. The 9 extra tables were imported; the 17
  `web9999_coins` and 17 `web9999_coin_readings` rows match the pre-import backup
  exactly.
- `fiatgodx_zipchain`: 6 tables. `zipchain_state` holds the newer VPS
  `chain.json` payload (144 blocks), not the older x10 payload (143 blocks). The
  file store stays active at height 143; no `zipchain-db.php` was created.
- `fiatgodx_loveriver`: created empty, matching the dump.
- `loveriver_web@localhost` and `loveriver_web@127.0.0.1` have `ALL PRIVILEGES`
  on the new databases. `fiatgodx_scan` was not changed.

Deviations and limits:

- The supplied `localhost.sql` attachment ended at 1,000,000 characters inside
  the `zipchain_state` INSERT. The missing ZipChain index DDL and
  `x10_mined_supply` view were rebuilt from `x10_fuse.py`; `web9999_health` was
  rebuilt from its dumped columns and matches the dumped table values. The tail
  of the dump and the old x10 state payload were not available.
- `web9999_files.content` and the private backup contain an old plaintext x10
  database password from the dump. Rotate that x10 password if it is still in
  use, and keep both backups private.
- Backups are root-owned with mode 700 directories and mode 600 files:
  `/home/administrator/backups/pre-x10-import-20261226-010031` and
  `/home/administrator/backups/x10-import-20261226-005955`.
- Checks passed: table counts 6/4/4/6/11, row counts match the dump baseline,
  `cjd_source` and `web9999_files` content checksums match, log IDs are
  contiguous, `/api/web9999/coins` returns 17 coins, `live-check.sh` passes, and
  no systemd units failed. ZipChain reports unreachable through
  `/api/web9999/` because the file-store-only mode has no `zipchain-db.php`; this
  is expected.
