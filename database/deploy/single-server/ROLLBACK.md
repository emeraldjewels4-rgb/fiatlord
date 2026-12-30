# Single-server rollback and drift runbook

Use these steps when a deploy, a limit change, or a hand edit goes wrong on
the VPS (`administrator@93.127.143.110`, `/home/administrator/fiatlord`).
Never print or commit secret values.

## Where backups live

- `apply-vps-limits.sh` copies each changed file to
  `/home/administrator/backups/limits-<timestamp>/` before it installs the
  repository copy. Paths inside the backup keep their absolute path layout.
- `deploy-single-server.sh --force` copies differing live files to
  `/home/administrator/backups/deploy-<timestamp>/live-before-deploy.tar.gz`
  before it syncs.
- Older manual backups: `/home/administrator/backup-disk-limits-*` and
  `/home/administrator/backup-compose-logging-*.yaml`.
- Database and chain backups are in `/home/administrator/backups/`.

## Restore a VPS system config

Run as root on the VPS, replacing `<timestamp>` with the backup directory:

```sh
backup=/home/administrator/backups/limits-<timestamp>
install -m 644 "$backup/etc/mysql/mariadb.conf.d/90-fiatgodx.cnf" /etc/mysql/mariadb.conf.d/90-fiatgodx.cnf
install -m 644 "$backup/etc/systemd/journald.conf.d/size-limit.conf" /etc/systemd/journald.conf.d/size-limit.conf
install -m 644 "$backup/etc/logrotate.d/btmp" /etc/logrotate.d/btmp
install -m 644 "$backup/etc/logrotate.d/bridge-relayer" /etc/logrotate.d/bridge-relayer
install -m 644 "$backup/etc/logrotate.d/loveriver-scan-ingest" /etc/logrotate.d/loveriver-scan-ingest
systemctl restart systemd-journald
```

Restore only the file you changed if the others are still correct.

## Roll back the single-server files

The repository `main` branch is the source for live files. To roll back:

1. Find the last good commit: `git log --oneline -- database/deploy/single-server`.
2. To deploy an older version, check out that file version in a new commit
   (for example `git revert <bad-commit>`), then run:

```sh
cd database/deploy/single-server
./deploy-single-server.sh
```

Do not hand edit the live `compose.yaml`. The drift check will report it.

## Recreate containers after a compose change

On the VPS:

```sh
cd /home/administrator/fiatlord/database/deploy/single-server
./stack config -q
./stack up -d --no-build
./wait-stack-healthy.sh
```

## Verify limits, drift, and disk

```sh
# Local, from database/deploy/single-server:
./check-live-drift.sh
./check-live-drift.sh --diff

# On the VPS:
sudo sh check-vps-limits.sh
sudo sh check-disk.sh
sh check-env.sh
systemctl status loveriver-limits-check.timer loveriver-disk-check.timer
journalctl -u loveriver-limits-check.service -n 20 --no-pager
journalctl -u loveriver-disk-check.service -n 20 --no-pager
```

If the limits check fails after a config restore, run `sudo sh apply-vps-limits.sh`
to put the repository copies back, then check again.

## Emergency disk fill

1. Check sizes: `sudo sh check-disk.sh`.
2. MariaDB binlogs: `sudo mariadb -e "PURGE BINARY LOGS BEFORE NOW() - INTERVAL 6 HOUR"`.
3. Docker logs: `sudo sh -c 'truncate -s 0 /var/lib/docker/containers/*/*-json.log'`.
4. Journal: `sudo journalctl --vacuum-size=1G`.
5. After space is free, run `sudo sh check-vps-limits.sh` and fix the failing setting.
