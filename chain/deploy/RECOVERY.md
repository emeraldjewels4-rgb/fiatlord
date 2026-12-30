# Follower stability and recovery runbook

Use this runbook for Ember and Tide followers. It covers the automatic checks,
self-heal, encrypted offsite backups, one-command restore, recovery drills and
staggered rollout. Never copy private keys into chat, logs or git.

## Quick status

One command shows seed and follower health, sync lag, peers, restart count,
peer churn, backup age and disk space:

```bash
bash /opt/loveriver-ember/chain/scripts/follower-status.sh --chain ember
bash /opt/loveriver-tide/chain/scripts/follower-status.sh --chain tide
```

The command exits 0 only when every check passes. Add `--alert-webhook URL` or
set `ALERT_WEBHOOK_URL` to test alerts. The monitor writes state in
`/var/lib/loveriver-<chain>/monitor-state.json` and marks failures with
`MONITOR_FAILED`. Repeated unchanged failures do not resend the webhook until
the repeat window ends (60 minutes by default). A recovery sends one notice.

## What runs automatically

| Job | Unit or timer | What it does |
| --- | --- | --- |
| Health monitor | `loveriver-<chain>-monitor.timer` (every 2 minutes) | Checks seed and follower health, block age, peers, sync lag, restarts, peer churn, backup age and disk. |
| Self-heal watchdog | `loveriver-<chain>-heal.timer` (every 2 minutes) | Restarts the follower with exponential backoff when it is down, has no peers or lags behind a healthy seed. |
| Encrypted backup | `loveriver-<chain>-backup.timer` (daily at 00:15) | Makes a verified snapshot archive and, when configured, an encrypted offsite copy. Keeps 7 copies by default. |
| Restore and sync drill | `loveriver-<chain>-restore.timer` (weekly, Sunday 02:15) | Restores the newest backup into a temporary directory, starts a temporary follower and proves it reaches the seed tip with matching hashes and balances. |

A full `bootstrap-vps.sh` install and every `deploy-remote.sh` update install
or refresh these units for Ember and Tide. The deploy also refreshes and
restarts `loveriver-<chain>-follower.service` and enables all four timers, so
the scheduled jobs start without manual steps. It creates missing follower,
fee-wallet and backup directories and writes a missing follower env file from
the checked-in profile template. Existing follower env values are kept.

After a normal deploy, confirm the timers are active:

```bash
systemctl list-timers 'loveriver-ember-*'
```

A live Ember or Tide install copied without `.git` has no update checkout. Run
`deploy-remote.sh --profile <chain> --adopt-existing <host>` once, or set
`UPDATE_ONLY=1 ADOPT_EXISTING=1` on `bootstrap-vps.sh`. The migration verifies
the live config and chain genesis, keeps operator files, saves the old checkout
as `/opt/loveriver-<chain>.pre-adopt-<stamp>`, and restores it if the update
fails.

Manual refresh is only needed if the code was pulled without the deploy script
(replace `ember` with `tide` for Tide):

```bash
cd /opt/loveriver-ember/chain
sudo install -m 0644 deploy/loveriver-ember-follower.service /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-monitor.service /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-monitor.timer /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-backup.service /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-backup.timer /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-restore.service /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-restore.timer /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-heal.service /etc/systemd/system/
sudo install -m 0644 deploy/loveriver-ember-heal.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now loveriver-ember-follower.service
sudo systemctl enable --now loveriver-ember-monitor.timer
sudo systemctl enable --now loveriver-ember-backup.timer
sudo systemctl enable --now loveriver-ember-restore.timer
sudo systemctl enable --now loveriver-ember-heal.timer
```

The heal watchdog runs as root because it calls `systemctl restart` on
`loveriver-<chain>-follower.service`. It waits for the seed to be healthy before
acting, uses backoff limits (60 seconds up to 1 hour by default), and stops
after 5 failed attempts. When it stops, it writes
`/var/lib/loveriver-<chain>/HEAL_STOPPED` and sends an alert when a webhook is
configured. Restarting the watchdog does not reset a stopped state; fix the
follower first, or remove `HEAL_STOPPED` only after the cause is clear.
Override defaults with `/etc/default/loveriver-<chain>-heal` (root-owned, 0600).

## Automatic self-healing

`chain/scripts/follower-heal.mjs` checks the seed and follower APIs. It acts
only when the seed is healthy and the follower is unreachable, has fewer than
`CHAIN_HEAL_MIN_PEERS` peers, or is more than `CHAIN_HEAL_MAX_LAG_BLOCKS` behind
(default 10). A healthy check clears attempts and the stopped marker. A dry-run
shows the planned action without touching the service:

```bash
node /opt/loveriver-ember/chain/scripts/follower-heal.mjs --chain ember --dry-run
```

State is in `/var/lib/loveriver-ember/heal-state.json`. The timer runs every 2
minutes. If the follower enters a restart loop, the watchdog stops at the limit
instead of restarting forever:

```bash
sudo systemctl status loveriver-ember-follower.service
sudo journalctl -u loveriver-ember-follower.service -n 100 --no-pager
sudo systemctl restart loveriver-ember-follower.service
bash /opt/loveriver-ember/chain/scripts/follower-status.sh --chain ember
```

Remove `HEAL_STOPPED` or let the next healthy watchdog run clear it after the
follower is healthy again.

## Backups and encrypted offsite copies

The backup job always writes a verified snapshot archive in
`/var/backups/loveriver-<chain>` and verifies its chain ID and genesis against
the profile config before finishing. To add an encrypted offsite copy, mount
the offsite storage at `/mnt/loveriver-offsite` (or set another path in
`CHAIN_OFFSITE_BACKUP_DIR` and add it to `ReadWritePaths` in the backup unit),
then create a root-owned `/etc/default/loveriver-<chain>-backup` with mode 0600:

```bash
# In /etc/default/loveriver-ember-backup, mode 0600, root-owned:
CHAIN_BACKUP_PASSPHRASE=<long random passphrase>
CHAIN_OFFSITE_BACKUP_DIR=/mnt/loveriver-offsite
```

Do not put the passphrase on a command line or in shell history. The offsite
copy is encrypted with the existing AES-256-GCM backup format; the local archive
stays in the private backup directory. Retention keeps the newest 7 archives
locally and offsite. Check the newest local and offsite copies:

```bash
bash /opt/loveriver-ember/chain/scripts/chain-restore.sh --chain ember --latest --verify-only
CHAIN_BACKUP_PASSPHRASE=... bash /opt/loveriver-ember/chain/scripts/chain-restore.sh \
  --chain ember --offsite-dir /mnt/loveriver-offsite --latest --verify-only
```

Both commands check the archive checksum, chain ID, keys isolation, snapshot
hash and genesis against the profile config.

## One-command follower restore

Stop the guessing. Restore the newest verified archive into the live follower
data directory with one command (replace `ember` with `tide` for Tide):

```bash
# Local backup directory:
sudo bash /opt/loveriver-ember/chain/scripts/follower-recover.sh --chain ember --latest

# Encrypted offsite copy (set the passphrase in a root-only environment or use
# --passphrase-stdin so it is read from one line on standard input):
sudo CHAIN_BACKUP_PASSPHRASE=... \
  bash /opt/loveriver-ember/chain/scripts/follower-recover.sh \
  --chain ember --offsite-dir /mnt/loveriver-offsite --latest
```

What it does:

1. Verifies the archive checksum, chain ID, genesis and snapshot before changing
   live files.
2. Copies the restored chain data into a temporary directory and keeps the
   follower's existing `meta/identity.json`.
3. Stops `loveriver-<chain>-follower.service`, moves the old follower data aside
   to `/var/lib/loveriver-<chain>/follower.pre-restore-<stamp>`, installs the
   restored data and starts the unit.
4. Waits for `/health` and checks `/api/status` for the expected chain ID and
   genesis. If it fails, it puts the old data back and restarts the old follower.

Live keys and configuration are not changed. The old data directory is kept
after success so you can inspect it or roll back by hand. Preview with
`--dry-run`. For an offline host, copy the archive and `.sha256` to the host and
run with `--archive FILE`; use `--no-restart` only when you intend to start the
unit yourself later.

After the command, confirm the follower:

```bash
bash /opt/loveriver-ember/chain/scripts/follower-status.sh --chain ember
curl -s http://127.0.0.1:8557/api/status   # chainId, genesisHash, height, peers
curl -s http://127.0.0.1:8557/api/peers
```

The follower is healthy when its chain ID and genesis match the seed, its
height is at the seed tip (or within the allowed lag), and peers are at least
1. Compare balances from `/api/accounts?limit=20` or the explorer. If the
follower is still behind, let it sync; do not delete data again.

To roll back manually after a successful restore:

```bash
sudo systemctl stop loveriver-ember-follower.service
sudo mv /var/lib/loveriver-ember/follower /var/lib/loveriver-ember/follower.restored
sudo mv /var/lib/loveriver-ember/follower.pre-restore-<stamp> /var/lib/loveriver-ember/follower
sudo chown -R loveriver-ember:loveriver-ember /var/lib/loveriver-ember/follower
sudo systemctl start loveriver-ember-follower.service
```

## Recovery drills

The weekly restore unit now runs a real restore and sync drill:

```bash
node /opt/loveriver-ember/chain/scripts/recovery-drill.mjs --chain ember
```

It restores the newest backup into a temporary directory, starts a temporary
follower on free loopback ports, waits for the seed tip, and checks chain ID,
genesis, head hash, total work, supply, account count and top-account balances
against the seed. It never stops or writes live data. On failure it writes
`/var/lib/loveriver-<chain>/RECOVERY_DRILL_FAILED` and alerts when
`ALERT_WEBHOOK_URL` is set. Run it by hand after any restore change, and inspect
`/var/lib/loveriver-<chain>/recovery-drill.json` for the latest result.

## Staggered follower rollout

Update followers in small batches. The script uses `deploy-remote.sh`, checks
health and restart counts after each batch, and pauses before the next batch on
any lag, lost peer, failed health check or restart-loop signal:

```bash
bash chain/deploy/rollout-followers.sh --profile ember \
  --hosts-file followers.txt --batch-size 1 --pause-seconds 30
```

`followers.txt` has one SSH target per line (`root@follower-1`). The first host
pushes the branch; later hosts use `--no-push`. If a batch fails, the script
prints the remaining hosts and exits non-zero. Fix the bad follower, then run
the command again for the remaining hosts. It does not resume automatically.
Use `--dry-run` to print the batch plan without connecting.

## Peer resilience

List at least two independent seeds in `CHAIN_P2P_PEERS` so one outage does not
stop sync:

```ini
CHAIN_P2P_PEERS=<seed-1>:20110,<seed-2>:20110
```

Each configured seed is dialled independently. Failed dials back off from 15
seconds up to 5 minutes, and a successful handshake resets that peer's backoff.
`/api/peers` lists connected peers. The monitor reports peer churn when
`/api/peers` changes more than `CHAIN_MONITOR_MAX_PEER_CHURN` peers between
checks. Use `CHAIN_P2P_DENY` for a bad peer or node ID.

## Escalation

Escalate and pause automation when any of these happens:

- `HEAL_STOPPED` appears, or the same follower restarts repeatedly.
- The monitor fails for sync lag, missing peers or stale backups after one
  restart and the next clean check.
- `follower-recover.sh` fails and rolls back, or the recovery drill fails.
- The seed and follower disagree on chain ID, genesis hash, head hash, supply or
  balances.

Keep the failing logs, archive checksums, `monitor-state.json`, `heal-state.json`
and `recovery-drill.json`. Do not rewrite genesis or delete live data. Use the
tested backup restore only after confirming the archive matches the published
genesis, then compare the recovered follower with the seed before reopening
traffic.

## Fault tests

The recovery code has end-to-end tests for torn block-store tails, encrypted
offsite backups, wrong-chain and tampered archives, failed follower restarts,
self-heal crash loops, monitor lag/restart/churn checks, rollout pause, peer
backoff and a real recovery drill:

```bash
cd /opt/loveriver-ember/chain
node --test --test-concurrency=1 test/follower-recovery.test.ts
```
