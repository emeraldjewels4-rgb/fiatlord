# Ember and Tide live launch record

Status: live on 2026-12-29.

Machine-readable record: [`ember-tide-launch-20261229.json`](ember-tide-launch-20261229.json).

This record contains public addresses only. It does not contain private keys.

## Chains

| Item | Ember | Tide |
| --- | --- | --- |
| Chain ID | `loveriver-ember-1` | `loveriver-tide-1` |
| Native coin | Ember (`EMBR`), 8 decimals | Tide (`TIDE`), 8 decimals |
| Genesis hash | `00363c77d5cc400d254fbc02f0efddda0c27aaf8b57b8332578f52400eec032c` | `0028fa617ee3a06c2bcbbef43263a417a275b1f0637181ead02eeddb4a50b271` |
| Genesis time | 2026-12-29 08:00:00 UTC | 2026-12-29 08:00:00 UTC |
| Genesis difficulty | 1,000 | 1,000 |
| Maximum supply | 21,000,000 EMBR | 21,000,000 TIDE |
| Block time | 15 seconds | 15 seconds |
| Block reward | 1 coin | 1 coin |
| Transfer fee minimum | 0.66 EMBR from block 1 | 0.66 TIDE from block 1 |
| Config | `chain/ember.config.json` | `chain/tide.config.json` |
| Seed peer | `93.127.143.110:20110` | `93.127.143.110:20120` |
| P2P port | 20110 | 20120 |
| API port (loopback) | 8555 | 8565 |
| Follower P2P port | 20111 | 20121 |
| Follower API port (loopback) | 8557 | 8567 |
| Explorer path | `/ember/` | `/tide/` |
| Explorer URL | https://loveriver.93-127-143-110.sslip.io/ember/ | https://loveriver.93-127-143-110.sslip.io/tide/ |
| Status API | https://loveriver.93-127-143-110.sslip.io/ember/api/status | https://loveriver.93-127-143-110.sslip.io/tide/api/status |

## Public addresses

| Role | Ember | Tide |
| --- | --- | --- |
| Treasury (950,000 coins) | `flVTUfSW7t4BzAb2kWx4urxY3ocQwRzXZRqT` | `flVQF3Ff2L7QSvqswQRVKtNZgM92uKmNQ95j` |
| Deployment (50,000 coins) | `flVK4JNzxLvfafXHapYztvPDUHEaggMmnxcb` | `flVT7tB9buyypd9y1cWbX76T2yJ2nXo4u62E` |
| Fee wallet | `flVFBxvAVxrn3z8iU9jAQ8FBFQB6TrpXZeej` | `flVE3mtXDQtChgYydEyGyhLYbQ3eaj84ghnG` |
| Miner | `flVNe9aFGieBCQqDkgJeZjYQ1LPtX8yXZ98d` | `flVBi2Pfe5hWSkozELqb1THeGCpuZKNcmu4t` |
| Burn | `flVW9zQFQr241iiRRHFLxzrJr5nwfGr1deJz` | `flVJE1Pb8BJVbHbs9oYjw7DaLHJRbjNQB6rK` |

## Notes

- Ember and Tide run beside Loveriver Entangle on the same VPS.
- Each chain has a seed node that mines and one follower node that does not mine.
- EVM is off for both chains. No market, DEX, bridge, or price feed is live.

## Backup and restore

- Ember backup job: `loveriver-ember-backup.timer` daily at 00:15. Restore-check timer: `loveriver-ember-restore.timer` Sunday at 02:15.
- Tide backup job: `loveriver-tide-backup.timer` daily at 00:30. Restore-check timer: `loveriver-tide-restore.timer` Sunday at 02:45.
- Archives and checksums are mode 0600 in `/var/backups/loveriver-ember` and `/var/backups/loveriver-tide` (mode 0700).
- Each Ember backup holds only Ember keys; each Tide backup holds only Tide keys. Entangle backups copy only `prices.sqlite` and contain no Ember or Tide keys.
- Restore test passed on 2026-12-29 for Ember at height 160: 161 blocks and 4 key files restored, and the restored data passed `snapshot.mjs verify`.

## Monitoring

- Ember monitor: `loveriver-ember-monitor.timer` every 2 minutes. Tide monitor: `loveriver-tide-monitor.timer` every 2 minutes.
- Each monitor checks its seed and follower for stalled height (over 5 minutes), lost peers (under 1 peer) and low disk space (under 10% free).
- Failures set `MONITOR_FAILED`, append to `monitor-alerts.log` in the chain data directory, and exit with code 1. A webhook can be set with `ALERT_WEBHOOK_URL`.
- On 2026-12-29 both monitors passed. Alert tests passed for stalled height, lost peers, low disk space and webhook delivery.
