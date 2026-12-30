# Chain profiles

The node has three compiled profiles. A profile fixes the chain ID, native coin,
fee schedule, ports, service account, paths and unit names.

| Profile | Chain ID | Config | User | Paths | Ports (p2p/api/evm) | Redis prefix | Explorer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Entangle | `loveriver-entangle-1` | `chain/chain.config.json` | `loveriver-entangle` | `/opt/loveriver-entangle`, `/var/lib/loveriver-entangle`, `/etc/loveriver-entangle.env` | 20100 / 8545 / 8546 | `loveriver:ratelimit` | `/` |
| Ember | `loveriver-ember-1` | `chain/ember.config.json` | `loveriver-ember` | `/opt/loveriver-ember`, `/var/lib/loveriver-ember`, `/etc/loveriver-ember.env` | 20110 / 8555 / 8556 | `loveriver:ratelimit:ember` | `/ember/` |
| Tide | `loveriver-tide-1` | `chain/tide.config.json` | `loveriver-tide` | `/opt/loveriver-tide`, `/var/lib/loveriver-tide`, `/etc/loveriver-tide.env` | 20120 / 8565 / 8566 | `loveriver:ratelimit:tide` | `/tide/` |

## Dry-run render and preflight

These commands print the planned paths, users, ports, files and units. They do
not write files, install units, start processes or read keys.

```bash
node chain/deploy/profile-render.mjs --profile entangle --dry-run
node chain/deploy/profile-render.mjs --profile ember --preflight
node chain/deploy/profile-render.mjs --profile tide --preflight --json
```

The Ember and Tide config files are `chain/ember.config.json` and
`chain/tide.config.json`. Their unit and env templates are in `chain/deploy/`.
The optional Docker Compose services use the `ember` and `tide` Compose profiles
and leave the live Entangle services unchanged.

## Safety guards

`bootstrap-vps.sh` and `deploy-remote.sh` accept the `entangle`, `ember` and
`tide` profiles. Entangle stays the default. Each profile uses its own service
user, paths, ports, config, env file and systemd units. Use
`bootstrap-vps.sh --profile <name> --dry-run` to print the selected profile's
plan without changing anything. Ember and Tide use fixed profile paths and
ports, require a miner key before a full install, and never change the live
Entangle install. A new follower can set `SNAPSHOT_DIR` on a full bootstrap to
restore a snapshot before first start; the script verifies it against the
profile config and refuses a different chain or genesis. `deploy-remote.sh
--profile <name>` updates only that profile. For Ember and Tide updates,
`bootstrap-vps.sh` compares the fetched config genesis with the live config and
live chain genesis before checkout. A mismatch exits before any file change or
service restart. If an update fails, it restores only that profile's checkout,
units and service. A live Ember or Tide install copied without a `.git`
directory must be migrated explicitly with `deploy-remote.sh --profile <name>
--adopt-existing <host>`, or with `UPDATE_ONLY=1 ADOPT_EXISTING=1` on
`bootstrap-vps.sh`. Migration clones the exact commit, verifies the live config
and chain genesis, keeps operator files, saves the old checkout as
`/opt/loveriver-<name>.pre-adopt-<stamp>`, and restores it if the update fails.
It refuses Entangle and incomplete installs. The Windows installer,
watchdog and backup task still refuse non-Entangle profiles. Windows support
remains Entangle-only until a profile-aware release lands.

`seed-preflight.sh --profile <name>` and `smoke-test.sh --profile <name>` read
the profile chain ID, native coin, ports, data paths and unit names from
`profile-render.mjs`. Seed preflight checks the profile config and unit template,
refuses a port collision with a running node, and uses the profile ports for its
firewall checks. Smoke test starts an isolated node with a generated profile
config and temporary data directory, and checks status, height gain, genesis
hash, peer count and a transfer.

No profile render or preflight step deploys a chain, installs a service or
generates a key.

## Ember and Tide preflight

Run this on the Ember or Tide host before start. It does not start the chain or
change the firewall:

```bash
sudo bash chain/deploy/seed-preflight.sh --profile ember
sudo bash chain/deploy/seed-preflight.sh --profile tide
```

It checks the checkout and profile, the selected config and genesis rules (fixed
timestamp, difficulty 1000, 1,000,000 native-coin allocations, 21,000,000 native
coin cap, no extra coins), EVM off on the reserved EVM port, the env file, the
miner key and the fee-wallet key against the configured native fee wallet, and
that the profile ports are free. It reads key files only to derive and compare
public addresses; it never prints private keys. Use `MINER_KEY`, `FEE_DIR`,
`ENV_FILE` or `PROFILE_CONFIG_PATH` to check non-default paths.

The default expected Ember and Tide genesis is pinned to the live chains:
timestamp `1798531200000` (2026-12-29T08:00:00Z), difficulty `1000`, Ember hash
`00363c77…` and Tide hash `0028fa61…`. A different config fails the check as
drift. Override `EXPECTED_GENESIS`, `EXPECTED_TIMESTAMP` or
`EXPECTED_DIFFICULTY` only for a deliberate new-genesis check.

## Follower recovery units

Ember and Tide ship follower, monitor, self-heal, encrypted backup and weekly
restore drill units. A full `bootstrap-vps.sh` install and every
`deploy-remote.sh` update install or refresh those units and enable the timers
automatically; no manual unit copy is needed. See [`RECOVERY.md`](RECOVERY.md)
for manual recovery, the one-command `follower-recover.sh` restore, the
`recovery-drill.mjs` check and the batched `rollout-followers.sh` procedure.
