# Runbook - Operator Checklist

## Pointers

- `deploy/DATABASE-OPTIONS.md` - database creation, schema, connector commands.
- `README.md` - layout, design and install commands.
- `deploy/secrets.env` - untracked local credentials; never edit a tracked file for secrets.

## Install / Upgrade

```bash
cp deploy/secrets.env.example deploy/secrets.env
chmod 600 deploy/secrets.env
$EDITOR deploy/secrets.env

./deploy/bootstrap-deploy.sh install
./deploy/bootstrap-deploy.sh upgrade
./deploy/bootstrap-deploy.sh --config-only   # connector config only
```

All three paths apply additive changes and run the read-only verification.
`schema.sql` creates tables if absent and replaces the `balance_after_insert`
trigger; it never drops tables.

## Verification

```bash
make -C deploy verify       # scripts/recon_check.py
make -C deploy coins        # scripts/coins_check.py --coins-check
```

`recon_check.py` compares `SUM(ledger_entries.amount)` per origin with
`cached_balance.balance`. It is read-only and exits:

- `0` PASS - all origins match.
- `1` FAIL - drift; inspect the reported origins.
- `2` HARNESS ERROR - driver, query or configuration failure.
- `3` BLOCKED - database unreachable.

The shared exit vocabulary is `0` PASS, `1` FAIL, `2` HARNESS ERROR, `3`
BLOCKED, `4` NOT RUN, `64` usage. Severity order is
`0 < 4 < 1 < 3 < 64 < 2`.

## Coins Check

```bash
python3 scripts/coins_check.py --coins-check
python3 scripts/coins_check.py --coins-check --json
```

- `0` FRESH - age <= max (default 86400 seconds).
- `1` STALE - age > max.
- `2` UNREADABLE TIMESTAMP - no usable timestamp.
- `3` BLOCKED - HTTP 503 with "refresh is not configured".
- `4` UNREACHABLE - server cannot be contacted.
- `64` USAGE - bad arguments.

Durations are always `Hh Mm Ss`; milliseconds floor to whole seconds.
Staleness is strictly `age > max`.

## Node Provisioning

For each of `windows`, `linux`, `x10`:

1. Create `fiatgodx_scan` and the `scan` user with the grants in
   `deploy/DATABASE-OPTIONS.md`.
2. Apply `sql/schema.sql`.
3. Install the Kafka Connect worker from `deploy/connect-distributed.properties`
   with a unique `rest.advertised.host.name` and the same `group.id`.
4. Replace the placeholders in the node's three files under
   `deploy/connectors/` and register them.
5. Run `recon_check.py` and confirm exit `0`.

`ledger_entries` is insert-only. `cached_balance` is maintained by the
`balance_after_insert` trigger, including the first row for an origin.

## Kafka Connect

- Each source connector includes only its local node's events.
- The source uses the `Filter` SMT with `OriginNodePredicate`; the predicate
  config key is `origin.node` and it drops null, unknown, or other-node origins.
- Mutable sinks use `insert.mode=upsert`.
- The ledger sink uses `insert.mode=insert` and `pk.mode=none`.
- `RegexRouter` strips the topic prefix so the sink writes to the table name.
- Sink errors are not tolerated; inspect the connector status rather than
  dropping records.

## Cron and Log Rotation

Install:

```bash
install -m 0755 scripts/cron/recon-wrapper.sh /usr/local/bin/recon-wrapper.sh
install -m 0755 scripts/recon_check.py /usr/local/bin/recon_check.py
install -m 0644 scripts/logrotate/recon /etc/logrotate.d/recon
```

Add a cron entry that runs the wrapper, for example:

```cron
0 * * * * root /usr/local/bin/recon-wrapper.sh >/dev/null 2>&1
```

The wrapper reads `/etc/recon/config` by default and logs to
`/var/log/recon.log`. Configure `MYSQL_*` and `RECON_CHECK` there.

## Web9999

The Web9999 coins endpoint is expected to return the coin state and use HTTP
503 with "refresh is not configured on this host" when refresh is absent. It
has not been deployed or verified by this scaffold.

## Remaining Work

- Deploy to the three hosts and register real connectors.
- Verify DNS, TLS, firewall and Web9999 paths.
- Run a rollback rehearsal and a production reconciliation.
