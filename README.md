# fiatlord

Four components share this repository:

| Path | What it is | Start here |
| --- | --- | --- |
| `chain/` | Self-contained proof-of-work blockchain node: consensus, P2P, HTTP API, explorer, wallet CLI and VPS deploy files | [`chain/README.md`](chain/README.md) |
| `database/` | Source-only MariaDB/Kafka sync and reconciliation scaffold across Windows, Linux and x10 nodes | [`database/README.md`](database/README.md) |
| `fusion/` | Dependency-free experimental language mixing Python-like and JavaScript-like syntax, with a lexer, parser, interpreter, CLI and tests | [`fusion/README.md`](fusion/README.md) |
| `build/`, `x10_*.py`, `RUNBOOK.md` | Dashboard build and worker, maintenance pipeline, and the Polygon sweep runbook | [`RUNBOOK.md`](RUNBOOK.md) |

The production-hub recovery evidence is kept in a separate, private archive;
this repository only points to it. See [`RECOVERY.md`](RECOVERY.md).

For what the project does and does not issue, see [`COINS.md`](COINS.md): NIGHTOWL is
the native chain coin, BUFFRUNE is a planned Bitcoin Rune, LoveriverEntangle/AUD
is a legacy mirror label, and BTC, ETH, USDC and similar assets are external.

The chain has no runtime dependencies: Node.js 24 runs the TypeScript sources
directly, and it has its own README, tests and ignore rules. The database tree
needs MariaDB and Kafka Connect, has not been deployed, and keeps its own
README and ignore rules.

### Fee-consolidation dry run

```bash
bun .scripts/apply-receiving-representations.cjs --plan "artifacts/fee-consolidation-plan.json" --workspace-root "."
```

`--workspace-root` is required in plan mode. Point it at the existing directory
that contains `.secrets/operator-treasury-fees/`. Each row’s `localKeyFile` is
resolved relative to that root, not the launch directory or the plan’s parent,
and must stay inside the wallet-record directory. Relative CLI paths themselves
are resolved from the launch directory; use absolute paths when launching from
elsewhere. The updater does not sign or broadcast transactions.

Use `--report-only` separately to generate the representation report in the
launch directory’s `artifacts/` folder without checking wallets or updating a plan.

#### Unimplemented features
- Binary bytecode scanning
- Real‑on‑chain balance verification (placeholder only)

### Supabase integration

The dashboard Worker provides `GET /api/supabase/session`. Supply a Supabase
access token in `Authorization: Bearer <access_token>`; the server validates it
with Supabase Auth and returns only the verified user ID. This endpoint does not
create accounts, add a login screen, or change the existing D1/MariaDB storage.
No Supabase schema is assumed.

The Worker also provides `GET /api/supabase/database` as a server-side database
connection check. Set `SUPABASE_SECRET_KEY` to a secret key (`sb_secret_...`) from
Supabase Project Settings → API Keys; the legacy `service_role` key works as the
value too. The route asks the Supabase Data API for its OpenAPI description with
that key, discards the description, and returns
`{ok:true,database:{connected:true},checkedAt}` when the key works and Postgres
answers. It returns 503 when `SUPABASE_URL` or `SUPABASE_SECRET_KEY` is missing,
and 502 when the key is rejected or the database is unreachable. A changed URL or
key is checked at once; the same answer is reused for 15 seconds so public calls
do not spend the project's API quota. The secret key stays in the Worker and is
never returned. A publishable key cannot run this check, so it stays the key for
`/api/supabase/session`. No table or schema is assumed. The exported
`supabaseDatabaseClient(env)` helper returns the same server-side client for
table queries.

Install with `npm ci`. Set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` from
Supabase Project Settings → API, and `SUPABASE_SECRET_KEY` for database access;
`.env.example` documents their names. For local Wrangler development, copy the
example to the ignored `.dev.vars` file and fill in your own project values. In
hosting, configure the same names as Worker variables/secrets. A service-role key
is not needed for the session route. Missing configuration returns 503 for
authenticated requests; missing or invalid tokens return 401. Responses are
private and never cached.

Run `npm run test:supabase` and `node build/check_site_worker.mjs` to verify locally.
Run `npm run build:worker` before using `build/site-fiatlord.deploy.json`: it now
uploads the bundled Worker, including the pinned Supabase SDK. The staging check
(`make_site_fiatlord.py --check`) fails when the bundle is missing or its Worker
id does not match the source. Wrangler's normal build bundles the source
entrypoint automatically. This setup does not deploy or contact a live Supabase
project until a token is submitted to the session endpoint or the database check
is called.

### AI advisor

The dashboard Worker provides `POST /api/ai/advisor` with a JSON body
`{"question":"..."}`. It sends the question and the latest public prices and hub
health to an OpenAI-compatible chat-completions API and returns
`{ok:true, answer, model, snapshotTimes:{pricesAt, hubAt}}`, where each time is
an ISO string or `null` when that snapshot is unavailable. The page shows both
times under the answer. Set `AI_API_KEY` as a Worker secret to enable it.
Optional `AI_API_BASE` (default `https://api.openai.com/v1`) and `AI_MODEL`
(default `gpt-4o-mini`) select the provider and model. Without `AI_API_KEY` the
route returns 503 and the page says the advisor is not configured. Questions are
limited to 1,000 characters, and the key is never returned or logged. The
advisor uses live prices from Worker memory, or the recent D1 price snapshot
when memory is empty. Each
visitor can ask up to 10 questions per minute; further requests return 429 with
`Retry-After` and a plain error sentence. The shared counter is stored in D1
(`ai_advisor_rate`, included in `build/site-fiatlord.schema.sql`) and updated and
read in one statement, so a new Worker isolate keeps the same limit and two
requests cannot both pass on the same count. The row is keyed by an HMAC-SHA-256
hash of the client IP, not the raw IP. Set `AI_RATE_SALT` as a Worker secret for
your own salt; if it is unset, a fixed fallback salt is used so the shared
counter still works across isolates. The Worker also keeps a shared daily budget
in D1 (`ai_advisor_budget`, one row per UTC day) so many IPs cannot spend the
whole key. The default limit is 200 requests per day; set `AI_DAILY_BUDGET` to a
positive whole number to change it. Over the budget the route returns 429 with
the error "The AI advisor has reached its daily budget. Try again tomorrow
(UTC).", plus `retryAfter`, `resetsAt`, and a `Retry-After` header. Each Worker
cron run and authenticated hub capture deletes expired rate rows and budget rows
from earlier UTC days. If D1 is unbound or fails, the Worker falls back to
in-memory counters for that isolate. This is an abuse guard, not a durable
billing control.

The page polls `GET /api/version` every five minutes and when the tab becomes
visible. When the Worker or page hash changes after a new deployment, the page
reloads to show the new interface. Run `node build/check_site_worker.mjs` to
verify the advisor and version routes locally, and
`npm run test:advisor:sqlite` to run the advisor rate-limit and budget SQL
against real `node:sqlite`.

The dashboard Worker and the chain RPC share one plain-JS advisor module,
`chain/src/advisor.mjs`, and the same `AI_API_KEY` (or `OPENAI_API_KEY`),
`AI_API_BASE` and `AI_MODEL` settings and prompt. The RPC serves
`GET`/`POST /api/ai/advisor` with chain status and AUD liquidity context. `GET`
stays public; `POST` needs an operator flag or token, and POST calls are
rate-limited and share the daily UTC budget (`AI_DAILY_BUDGET`, default 200),
persisted in the node data directory across restarts. See
[`chain/README.md`](chain/README.md#ai-advisor-in-the-rpc).
Run `cd chain && npm run rpc:node` to start the local RPC node on
`http://127.0.0.1:8555`.
