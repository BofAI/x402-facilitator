# x402 Facilitator

Multi-chain **HTTP 402 Payment Required** facilitator. It verifies payment payloads
off-chain and settles them on-chain, on the upstream **x402 TypeScript** ecosystem
(`@x402/core` + `@bankofai/x402-tron` + `@x402/evm`).

A TypeScript/Node service.

## Features

- `verify` / `settle` / `supported` endpoints backed by official `@x402/core`.
- TRON `exact` (EIP-3009 / Permit2) + `exact_gasfree`; EVM (BSC) `exact`.
- `upto` (Permit2 up-to-max settlement, TRON + EVM) and `batch-settlement` (channel deposit/voucher/claim/settle/refund, TRON + EVM).
- Wallet signing through `@bankofai/agent-wallet`: external providers keep keys
  outside this process; `raw_secret` loads keys locally.
- Settlement persistence keyed on the on-chain authorization identity, with
  seller-scoped query APIs.
- API-key auth, dynamic rate limiting, Prometheus metrics.
- 1Password-or-local secret configuration.
- GasFree Open API transparent proxy (HMAC) for TRON `exact_gasfree`.

## Quick start

### Prerequisites

- Node.js 24.22.1+ (24.x) or 26.12.1+. Docker and CI pin 24.22.2.
- PostgreSQL
- A configured agent-wallet v3 provider (`raw_secret`, `privy`, or `wallet_cli`)
- For the built-in configs, a reachable 1Password Connect endpoint and a token with read access to the environment’s vault.

### Install and run

```bash
npm ci
FACILITATOR_SERVICE_ENV=dev npm run dev
```

Default listen address: `http://0.0.0.0:8001`.

### Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Run with `tsx watch` (reload on change) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server (`dist/index.js`) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests (vitest) |
| `npm run test:postgres` | Real PostgreSQL tests; requires a disposable local `SPONSORING_TEST_DATABASE_URL` |

## Development and releases

The repository uses `develop` for normal integration and `main` for stable,
deployable releases. Create ordinary work from `develop` and open
`feature/*` pull requests back to `develop`. Service versions and release
tags are prepared only on release or hotfix branches.

- [Contributing guide](./CONTRIBUTING.md)
- [Branching and Docker release workflow](./BRANCHING.md)
- [Changelog](./CHANGELOG.md)

## Configuration

Choose a YAML configuration source explicitly. Set `FACILITATOR_SERVICE_ENV=dev` or
`FACILITATOR_SERVICE_ENV=prod` to select the matching baked-in environment config, or
set `FACILITATOR_CONFIG_PATH` to an explicit YAML file; the explicit path takes
precedence. The process fails before startup when neither is set.

Configure the main database URL, the DevCenter API key database URL, and at
least one enabled network under `facilitator.networks`.

Optional Nile/Shasta Approval resource sponsoring supports SQLite or shared PostgreSQL
storage. Both built-in configs enable Nile-only sponsorship and require
an operator-provisioned Owner and a restricted `resource-active` wallet before
startup. Other configured payment networks remain enabled.
SQLite still requires business PostgreSQL. Shared Owners must use the same PG
ledger and configuration; do not switch ledgers while recovery debt remains.

One process can sponsor both Nile and Shasta: set `resource_sponsoring` to a list
of complete per-network configurations. The existing single-object format remains
supported. Each entry has its own Owner, wallet, permission, assets, limits and
API-key policy; each network must also be enabled under `facilitator.networks`.
Duplicate networks (including decimal/hex aliases) are rejected. SQLite entries
must use distinct absolute file paths. PostgreSQL entries share the application
connection pool and are isolated by network and Owner.

The built-in configs use `onepassword.sponsoring_owner` for their Nile Owner addresses.

| Environment | 1Password reference |
| --- | --- |
| `dev` | `x402-facilitator-dev/sponsoring/owner` |
| `prod` | `x402-facilitator/sponsoring/owner` |

Provision each `owner` field with its environment's TRON address before
deploying. Facilitator resolves and validates the address at startup. Custom
configurations can set `resource_sponsoring.owner` directly. With multiple
sponsoring entries, set `owner` on each entry that does not use
`onepassword.sponsoring_owner`.

For example, after provisioning the addresses, wallets, assets and stake:

```yaml
resource_sponsoring:
  - network: "tron:3448148188"
    storage: { type: postgres }
    owner: "REPLACE_WITH_NILE_OWNER"
    wallet_id: "nile-resource-active"
    permission_id: 3
    require_api_key: false
    assets: ["TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"]
    energy_stake_sun: "10000000000"
    bandwidth_stake_sun: "20000000000"
    budget_sun: "500000000"
    management_bandwidth: "5000"
  - network: "tron:2494104990"
    storage: { type: postgres }
    owner: "REPLACE_WITH_SHASTA_OWNER"
    wallet_id: "shasta-resource-active"
    permission_id: 3
    require_api_key: true
    assets: ["REPLACE_WITH_SHASTA_TOKEN"]
    energy_stake_sun: "10000000000"
    bandwidth_stake_sun: "20000000000"
    budget_sun: "500000000"
    management_bandwidth: "5000"
```

Each network runs its own recovery loop. A degraded network does not block
sponsorship on healthy networks. `GET /sponsoring/ready?network=tron:3448148188`
checks one network. Without the query, a single entry keeps the existing response;
multiple entries return `ready`, `mode` and a `networks` array, with HTTP 200 only
when all entries are ready. Use network-specific probes if traffic should continue
to healthy networks while another is recovering.

Use `/health` for process liveness. Sponsoring readiness returns 200 when ready,
404 when disabled, 409 during reconciliation, and 503 during startup or degradation.
A 409 from recovery includes `Retry-After: 15`. Monitor sustained
`trc20_sponsoring_ready == 0` per configured network separately from HTTP 5xx.
A nonzero `trc20_sponsoring_active_operations` can reflect resources regenerating
after a confirmed reclaim, even when new work is permitted.

On startup and each recovery pass, the owner-locked worker revisits pending
Approvals in the existing ledger. After the solidified block timestamp passes
the signed expiry, it checks the original transaction ID. A successful receipt
also requires sufficient current allowance for sponsorship success. A known
contract failure or absence from both solidified lookups resolves the attempt
as failed. Inconsistent responses and RPC failures keep the reservation for a
later pass. The worker never resubmits an Approval or retries a payment.
The normal reclaim, inventory and capacity checks still apply. Keep the same
database and resource owner on upgrade. No manual status changes are needed.

### Payment HTTP errors

`/verify` and `/settle` retain their protocol fields on non-2xx responses.
Malformed payment fields, unsupported scheme/network pairs and known signature
format errors return 400. Sponsorship access denials return 403 and recovery
conflicts return 409. Internal errors return 500, uncertain chain outcomes
return 502, and known RPC or storage outages return 503. Never automatically
resubmit a payment after an ambiguous response. Check the original transaction.
Ordinary protocol outcomes such as insufficient balance and pending settlement
can still return 200 with a negative result. Clients using HTTPFacilitatorClient
must handle VerifyError and SettleError for non-2xx responses.

### Sponsorship ledger

PostgreSQL sponsorship owns only `sponsoring_operations`, `sponsoring_actions`
and `sponsoring_expirations`. Their `pool` field is a deterministic SHA-256
identifier of the canonical network/Owner pair, not a foreign key to a pool table.
Permissions and limits come from YAML on each start. All replicas using the same
Owner must deploy identical settings; the database no longer checks configuration
equality. Lowering limits preserves existing obligations and can deny new work
until usage is below the new limit. Do not remove a network or change its Owner
while it still has recovery obligations.

**Upgrade from the five-table ledger:** stop all old instances, back up the
database, then start the new version. Startup transactionally remaps every stored
pool's records (including networks not currently enabled), preserves signed bytes
and recovery progress, and drops `sponsoring_pools` and `sponsoring_version`.
It refuses migration while an old Owner execution lock is held. Do not use a
mixed-version rolling upgrade: an idle old process could resume using old pool
IDs or recreate the retired tables. Rollback requires stopping the new instances
and a deliberate database restore/reconciliation, not just rolling back the image;
never restore an old snapshot blindly after new chain actions have occurred.

Permit2 settlement checks the on-chain nonce before broadcasting and uses a
PostgreSQL advisory lock for each network/owner/nonce, across tokens and schemes.
Concurrent requests for the same authorization receive HTTP 503 with
`Retry-After`; already consumed nonces return a failed settlement without a new
transaction. The lock uses a separate, lazily connected pool so it cannot starve
the sponsoring ledger's connections. `database.max_open_conns` bounds each pool:
allow up to twice that many PostgreSQL connections per instance. Nonce RPC or
lock acquisition failures stop settlement before execution. This is not an
exactly-once guarantee for transactions whose broadcast outcome is unknown or
for chain reorganizations; reconcile ambiguous transactions before retrying.

`resource_sponsoring.require_api_key` defaults to `true`. Set it to `false` only
for Nile to allow sponsorship without `X-API-KEY`; other networks reject this
setting at startup. Built-in dev opts out of API-key authentication; prod keeps it
enabled. Receiver address validity, asset restrictions, signed approval validation, resource budgets,
recovery and concurrency checks remain enforced. Anonymous requests retain the
anonymous rate limit (dev: `10/minute`, in-memory per instance); with Redis/Valkey, verify and settle share
the anonymous counter, so sequential calls may need to wait for `Retry-After`.
This opt-out exposes test resources to anonymous consumption. Restart the service
after changing the setting; it does not grant an authenticated identity or access
to merchant settlement feeds.

Resource sponsoring accepts any valid TRON payment recipient; there is no receiver
allowlist. The legacy `resource_sponsoring.pay_to` string-list field is accepted
but ignored for existing deployments and has been removed from both built-in configs.
This broadens who can benefit from resources, without bypassing payment signatures,
asset policy, API-key settings or resource limits.

Secrets resolve **env first, then 1Password**. Secret references keep the
`vault/item/field` format. `onepassword.mode` selects `connect` (built-in dev and prod)
or `service_account` (the default when omitted). Each mode uses its own credentials. Connect uses `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN`;
Service Accounts use `OP_SERVICE_ACCOUNT_TOKEN` / `onepassword.token`.
Connect supports vault/item names or IDs and field IDs or unique labels. Duplicate
names/labels are rejected; use IDs to disambiguate. Requests have a 10-second
resolution timeout and do not follow redirects. Use HTTPS, or HTTP only over a
trusted private connection to Connect. Inject tokens at runtime, never in Git.
Required PG credential resolution failures prevent startup; optional RPC/GasFree
credentials retain their existing fallback/disabled behavior. Relevant env vars:

| Var | Purpose |
|---|---|
| `FACILITATOR_SERVICE_ENV` | `dev` or `prod`; selects the matching baked-in config file |
| `FACILITATOR_CONFIG_PATH` | Explicit config path; overrides `FACILITATOR_SERVICE_ENV` |
| `TRON_GRID_API_KEY` | TronGrid rate limits (shared across TRON networks) |
| `GASFREE_API_KEY[_NILE\|_MAINNET]` / `GASFREE_API_SECRET[...]` | GasFree relayer creds (gate `exact_gasfree`) |
| `UPSTREAM_NILE_BASE` / `UPSTREAM_MAINNET_BASE` | Override GasFree upstream bases |
| `OP_SERVICE_ACCOUNT_TOKEN` | 1Password service-account token |
| `OP_CONNECT_HOST` | Connect base URL accessible from the Facilitator container (connect mode only) |
| `OP_CONNECT_TOKEN` | Connect access token with read access to the referenced vaults (not a Service Account token) |
| `RATE_LIMIT_STORE` | `memory` (default) or `redis` for shared counters across replicas |
| `RATE_LIMIT_REDIS_URL` / `REDIS_URL` | Redis/Valkey connection URL; use `rediss://host:6379` for TLS (required when `RATE_LIMIT_STORE=redis`; needs the optional `ioredis` dep) |
| `RATE_LIMIT_REDIS_PASSWORD` | Optional raw Redis/Valkey password; overrides 1Password and the URL password, without URL encoding |
| `TRUST_PROXY_FOR_RATELIMIT` | `true` to key anonymous limits on `X-Forwarded-For` (set **only** when the direct peer is a trusted proxy; the rightmost XFF entry is used, so append-style proxies like nginx `$proxy_add_x_forwarded_for` are safe. Default off keys on the socket peer) |

For shared Valkey rate limits, set `RATE_LIMIT_STORE=redis` and
`RATE_LIMIT_REDIS_URL=rediss://your-valkey-host:6379`. To read the password from
1Password, configure `onepassword.redis_password` with a vault/item/field reference
(for example `x402-facilitator_dev/valkey/password`). This uses the same
`onepassword.mode` and Connect or Service Account credentials as the other secrets.
Password precedence is `RATE_LIMIT_REDIS_PASSWORD` → `onepassword.redis_password`
→ credentials embedded in the URL. Explicitly empty passwords or failed configured
secret lookups abort startup; memory storage does not read this secret.
An ACL username can be supplied in the URL (`rediss://limiter@your-valkey-host:6379`).
TLS certificate verification remains enabled. For a private CA, mount its PEM file
and set `NODE_EXTRA_CA_CERTS` to its container path before starting Node.js.
Alternatively, set `rate_limit.store` and `rate_limit.redis_url` in YAML;
the store environment variable and either URL environment variable override YAML.
The dev config enables TLS Valkey and references
`x402-facilitator-dev/redis/VALKEY_PASSWORD` through Connect.
`VALKEY_EXPIRE` is not used: counter expiration follows each configured rate-limit window.

BSC transaction creation and broadcast use the primary RPC. Receipt confirmation waits up
to 15 seconds on the primary, then up to 45 seconds on the independent fallback for the
same transaction hash; it never rebroadcasts the transaction.

> Fees were removed from the TRON facilitator schemes in SDK `1.0.1` — the `exact`/`upto` proxies transfer exactly `amount` and the GasFree relayer handles its own fee terms. There is no `base_fee` config and no `/fee/quote` endpoint.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | Liveness (no auth / rate-limit) |
| `GET` | `/supported` | Supported scheme/network kinds |
| `POST` | `/verify` | Verify a payment payload |
| `POST` | `/settle` | Settle on-chain; rate-limited; persists a settlement |
| `GET` | `/payments/tx/{hash}` | Lookup by settlement tx hash |
| `GET` | `/payments?network=&nonce=[&asset=&payer=]` | Lookup by authorization identity |
| `GET` | `/payments` | Authenticated seller's settlement feed (`?limit=&offset=`) |
| `GET` | `/metrics` | Prometheus (main port, or a separate `monitoring.port`) |
| `ALL` | `/mainnet/*`, `/nile/*` | GasFree transparent proxy (HMAC) |

Lookups are seller-scoped when the request carries a valid `X-API-KEY`.

## Database

The `settlements` table (created on startup) is keyed on
`(network, scheme, asset, payer, nonce)` — the on-chain authorization identity — with
a partial-unique index enforcing one successful settlement per authorization.
The main database also backs PostgreSQL sponsoring and Permit2 advisory locks.

### DevCenter API key database

Facilitator requires a DevCenter connection for API key reads. Both built-in
configurations set `onepassword.api_key_database_url`. Provision
the field in each vault before deploying its image.

| Environment | 1Password reference |
| --- | --- |
| `dev` | `x402-facilitator-dev/psql/devcenter-url` |
| `prod` | `x402-facilitator/psql/devcenter-url` |

Store the DevCenter host, port and database name in `devcenter-url`, using the
same URL format as `psql/url` (including `postgresql+asyncpg://`). When the URL has
no credentials, Facilitator uses the same `onepassword.database_user` and
`onepassword.database_password` references as the main database. A complete DSN
can still supply its own credentials. In DevCenter, grant the configured role
database `CONNECT`, schema
`USAGE`, and `SELECT` on `api_keys_plus(key, seller_id, is_active)`. The connection uses verified TLS by
default. For a private CA, configure the Node trust store, for example with
`NODE_EXTRA_CA_CERTS`. For local testing, use `api_key_database.url` and, if needed,
`api_key_database.ssl_mode: disable`. Set TLS through `ssl_mode` and omit
`options`, `statement_timeout`, and `query_timeout` from the DSN. An explicit
1Password reference takes precedence over a local URL.

DevCenter owns the key tables and manages key issuance and revocation. Facilitator
reads only active keys, using one dedicated connection per process. Ensure the
target database has the original `seller_id` for each key so existing settlement
history remains associated with the correct seller. Facilitator creates its
settlement schema on the main database and reads `api_keys_plus` only from
DevCenter.

Startup requires a successful key read from DevCenter. After
startup, keys are read from memory and refreshed every
`rate_limit.api_key_refresh_interval` seconds (default 60). If refreshes fail,
the last successful snapshot is valid for up to three refresh intervals. After
that, requests with `X-API-KEY` to `/verify`, `/settle`, and the payment lookup
routes return HTTP 503 until a refresh succeeds. Anonymous requests continue
under the existing anonymous policy.

## SDK consumption

Dependencies are pinned to published npm artifacts:

- Official `@x402/core`, `@x402/evm`, and `@x402/extensions`: `2.29.0`.
- TRON mechanism and resource extension: `2.1.1`.
- Agent Wallet: `3.1.0-beta.1` (explicit prerelease pin).

The root installation pins all Zod users to `4.6.6` to reject oversized constrained
collections before validating elements. Compatibility tests cover official Core
schemas and existing payment payloads; keep this override when refreshing dependencies.

Resource execution and coordination use the independent
`@bankofai/x402-tron-extensions` package. The service retains its wallet signing
bridge, receipt fallback, database-backed Permit2 replay guard, and lifecycle
logging through official Core hooks.

The EVM wallet bridge shares an in-process nonce queue per network and wallet.
It retains each unmined transaction's hash and signed bytes even when the pending
nonce advances. If the pool drops an earlier transaction or a broadcast response
is lost, the next send first rebroadcasts the original bytes in nonce order.
Only a fresh transaction's explicit insufficient-funds, fee-cap or transaction-underpriced
node rejection releases that reservation. Failed recovery blocks new signing;
an advanced mined account nonce can release the consumed original. This state is
in memory and does not provide durable restart recovery or cross-process nonce coordination.

To exercise Gateway and Facilitator together with real HTTP and a disposable
PostgreSQL database, build the Gateway checkout, then run:

```bash
GATEWAY_COMPAT_ROOT=/absolute/path/to/x402-gateway \
SPONSORING_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:5432/sponsoring_test \
npm run test:gateway
```

This suite uses real payment signatures and database persistence, checks replay
and seller isolation, and exercises resource recovery after restart. Chain I/O
is simulated and no public-chain transaction is submitted.

## Docker

```bash
docker build -t x402-facilitator .

docker run -p 8001:8001 -p 9001:9001 \
  -e FACILITATOR_SERVICE_ENV=dev \
  -e OP_CONNECT_HOST -e OP_CONNECT_TOKEN \
  -v "$PWD/logs:/app/logs" \
  x402-facilitator
```

The container runs as non-root (uid/gid 1000); make sure the host `logs/`
directory is writable by that uid before bind-mounting it. Configure the selected
v3 wallet provider and mount its required configuration. The `wallet_cli`
provider needs a compatible wallet-cli executable.
Port `9001` is only
needed when `monitoring.port` differs from `server.port`.

When file logging is enabled, the active file keeps its configured name and
rotates before the next line would take it over 50 MiB. Five archives are kept
by default (`app.log.1` is the newest). Set `logging.max_file_bytes` and
`logging.max_archives` in a custom YAML file to change the limits. Log collectors
should follow the active path across renames. Each output queue is limited to
1 MiB. Monitor `logging_dropped_lines_total` for dropped lines on a slow or
unavailable output. Normal shutdown allows up to two seconds to drain file logs.
Configure container stdout/stderr retention through the Docker logging driver.

Each configured TRON network shares 2,048 in-memory settlement slots and admits
up to 64 concurrent attempts per process. An unresolved record keeps its slot
and remains available for retry with the original transaction or GasFree trace
ID. Retries must use the original seller identity. A rotated API key for the same
seller works, and anonymous submissions require anonymous retries. When capacity
is exhausted, new payments receive HTTP 503 before submission.
Monitor `tron_settlement_slots_used` and `tron_settlement_admission_rejections_total`.
Pending records are process-local and survive only until the process exits.

The built-in dev and prod configs set `onepassword.agent_wallet_password` to
`wallet/agent_wallet_password` in their respective 1Password vaults. Custom
configs can select their own reference.

```yaml
onepassword:
  agent_wallet_password: "<vault>/<item>/<field>"
```

In each wallet-cli entry that uses this password, set `params.password` to the
literal marker `facilitator:1password` in `wallets_config.json`. Agent Wallet
requires this field to construct the signer. All entries using the marker share
the configured password cache. Startup loads the password before accepting requests
and fails if 1Password cannot provide it. Later signing requests use the cache
without accessing 1Password, even if the startup token has since expired.
The password stays cached in memory until Facilitator exits, with no expiration
or automatic refresh. Restart Facilitator after changing the password. Agent
Wallet passes a one-use copy to wallet-cli over stdin and disposes of the copy
after signing. Normal shutdown clears the cached password and outstanding copies.

Each Facilitator process runs one Wallet CLI operation at a time by default
across all networks and signers. Each signing operation holds its slot through
any compatibility handshake after a wallet migration. Up to four operations can
wait for a slot for 30 seconds. Expired requests are skipped at handoff.
Overloaded EVM Batch authorizer requests return HTTP 503 and
`Retry-After`. Increase `wallet_cli.max_concurrent` only after measuring the
container's memory headroom with real signing load. Monitor
`wallet_cli_active_operations`, `wallet_cli_queued_operations` and
`wallet_cli_admission_rejections_total`.

Both `config/facilitator.config.dev.yaml` and
`config/facilitator.config.prod.yaml` are baked into the image. Select one at
runtime with `FACILITATOR_SERVICE_ENV=dev` or `FACILITATOR_SERVICE_ENV=prod`; no
config-directory mount is required. `FACILITATOR_CONFIG_PATH` remains available
for an explicit custom path.
Inject `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` at container runtime. The Connect
token for the selected environment must have read access to its referenced vault.

## Status

Local validation covers real signatures, HTTP verification and settlement,
resource sponsorship, and PostgreSQL recovery. Chain I/O is isolated in automated
tests. Live-chain acceptance must be repeated for this exact dependency set before
deployment; earlier release evidence does not validate a dependency upgrade.

### Database URL in 1Password

Dev and prod resolve the database URL from `onepassword.database_url` (a
`vault/item/field` reference). Set the `url` field in the respective `psql` item
to a full PostgreSQL connection URL, including scheme, host, port and database.
Keep it free of credentials when using the separate `database_user` and
`database_password` references. Dev uses Connect; prod uses Service Accounts.

`database.url` remains supported for existing/custom configurations. An explicit
`onepassword.database_url` takes precedence, and resolution failures stop startup
without falling back to the YAML URL. URL source values are not included in
validation errors. The repository does not provision 1Password items: ensure both
environments have the configured `url` field before deploying this version.

### TRON resource confirmation latency

Sponsoring resource transactions use successful packed FullNode receipts instead
of waiting for solidification before Approval. Resource availability is still
checked before broadcasting Approval. Inventory reconciliation and expired
transaction recovery retain solidified reads, and reclaim anchor checks remain
in place. Packed confirmation does not provide solidified finality. This reduces
the confirmation wait in the synchronous payment path; actual latency and proxy
timeout behavior require live deployment validation.

Before continuing a sponsored payment, Approval confirmation requires both a
successful packed receipt for the original Approval transaction and sufficient
allowance. Observing allowance alone does not establish transaction ordering.
Pending or failed Approval receipts do not release settlement; no solidification
wait is introduced.

### Environment-specific mounts and Key refresh

Bundled dev logs use `/data/logs/facilitator`; bundled prod logs use `/app/logs`
to match the existing production bind mount
`/data/logs/facilitator-v2-logs:/app/logs`. Mount the directory selected by the
runtime YAML and make it writable by UID/GID 1000. Image tags do not select a
log directory or a secret provider.

Production preserves the 5-second API Key cache refresh interval; dev uses
60 seconds. New or disabled Keys are observed on a subsequent successful cache
refresh. This setting controls database polling, not request rate limits.
The env example lists Connect credentials for dev and Service Account credentials
for prod; the two providers are intentionally independent.
