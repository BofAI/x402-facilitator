# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.3.8-rc.2] - 2026-12-31

### Changed

- Pin TronWeb 6.5.3 for Facilitator and both TRON SDK packages. Use Node.js 24.24.0 in CI and Docker.

## [2.3.8-rc.1] - 2026-12-31

### Fixed

- Reconcile previously stuck TRON Approvals using solidified chain evidence without rebroadcasting payments.
- Return 409 for sponsoring recovery and 404 for disabled readiness. Distinguish malformed payment requests from RPC and service failures on verify and settle.
- Update the ws override to 8.23.4.

## [2.3.7] - 2026-12-14

### Fixed

- Share a bounded Wallet CLI queue across networks. Run one signing operation at a time by default, including compatibility checks after wallet migration. Skip expired requests at slot handoff and return a retryable HTTP 503 when EVM Batch authorizer requests, including refunds, exceed capacity.
- Bound TRON pending settlements per network. Preserve the original transaction or GasFree trace for the submitting seller and reject new work before submission when capacity is full. Allow a matching Permit2 retry from that seller to reconcile its original receipt after the nonce is consumed.
- Bound log queues under backpressure. Rotate the active file at 50 MiB and keep five archives by default. Export metrics for dropped lines and settlement admission.

## [2.3.6] - 2026-12-03

### Added

- Log GasFree proxy failures with the Prometheus route and status labels, a request ID, and redacted upstream diagnostics. Attribute request body limit rejections to the matched GasFree route.
- Report the serving build in startup logs and HTTP response headers. Publish TN images under the candidate tag as well as the rolling `dev` tag.

## [2.3.5] - 2026-12-02

### Changed

- Upgrade the TRON SDK and resource extension to 2.1.6. TRON batch refund settlements require a receiver-authorizer signature in the request.

### Security

- Limit GasFree proxy signing and forwarding to supported business methods and paths. Reject upstream redirects.
- Upgrade the transitive WebSocket dependency to ws 8.23.1 for GHSA-37g9-w4hg-h9qr.

## [2.3.4] - 2026-11-26

### Changed

- Upgrade the TRON SDK and resource extension to 2.1.5 and official x402 Core, EVM, and extensions to 2.32.0.
- Preserve existing HTTP error codes, retry headers, and settlement-record behavior for Permit2 preflight failures.
- Preserve hex-encoded EIP-3009 authorization values for EVM Exact and the `invalid_payload` error on both verification and settlement, including persisted settlement failures.
- Accept legacy hex-encoded EVM Exact Permit2 authorization integers in verification and settlement and preserve the submitted nonce for settlement lookups.
- Preserve settlement records when optional addresses or other metadata exceed PostgreSQL column limits. Record those values as NULL and extract batch payer identity from the channel.
- Use the published stable Agent Wallet 3.0.0 release.

### Security

- Pass PR branch names and audit report paths to the audit workflow as data.
- Update the image's npm to 11.21.3 for patched bundled dependencies and require the patched Debian PAM package.
- Use a minimal Debian 13 runtime that omits gzip, `libacl1`, `ncurses-bin`, and `util-linux` and includes the patched `zlib1g` package.
- Remove the system OpenSSL package from the runtime image to address CVE-2026-107494 and CVE-2026-124709. Node continues to provide TLS through its embedded OpenSSL.

## [2.3.3] - 2026-11-24

### Changed

- Upgrade the published TRON SDK and resource extension to 2.1.4 and align on TronWeb 6.5.2.
- Reject invalid TRON Exact assets, zero amounts, and unsupported USDT transfer methods before settlement. The updated TronWeb adapter accepts 20-byte hex asset addresses for contract reads.

## [2.3.2] - 2026-11-13

### Changed

- Require a dedicated read-only DevCenter PostgreSQL connection for API key reads. Set the `psql/devcenter-url` field in the dev and prod 1Password vaults before deployment.
- Load the Nile sponsoring Owner through `onepassword.sponsoring_owner` in the built-in configs. Set `sponsoring/owner` in each environment's vault.
- Refuse startup when the first DevCenter key read fails. During an outage, API key authentication uses the last successful snapshot for up to three refresh intervals and returns HTTP 503 for keyed requests after expiry.
- Load the configured wallet-cli password at startup through 1Password and cache it in memory for the process lifetime. Fail startup if the password cannot be read. Pass each signing lease through stdin and exclude 1Password environment variables from wallet-cli. Restart Facilitator to reload a changed password.

## [2.3.1] - 2026-11-10

### Changed

- Upgrade the Boa TRON SDK and resource extension to 2.1.2 and use a single TronWeb 6.5.1 installation.
- Update the Node.js runtime used by Docker and CI to 24.22.2 and refresh the runtime and development dependencies.
- Use 1Password Connect in production. Set `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` at runtime with read access to the production vault.

### Security

- Update Hono Node Server to 2.1.6, Axios to 1.21.1, follow-redirects to 1.16.3, Zod to 4.6.7, and the lint toolchain's minimatch to 11.0.5.

## [2.3.0] - 2026-11-03

### Changed

- Pin published TRON SDK and resource extension 2.1.1 with official x402 2.29.0.
- Release fresh EVM nonce reservations after explicit insufficient-funds, fee-cap, or transaction-underpriced node rejections.
- Retain unmined signed transactions per nonce and rebroadcast the original bytes before allocating past a dropped transaction; keep recovery failures blocked until the original is accepted or its nonce is mined.
- Align compatibility assertions with Core 2.29 verification hooks and EVM invalid-payload errors.
- Refresh follow-redirects to 1.16.2 in the lockfile.

- Support Agent Wallet 3.1.0-beta.1 with its native Zod 4 dependency, retaining
  wallet-backed EVM/TRON transaction signing and restricted Resource Owner signing.
- Use official x402 Core, EVM, and generic extensions with the aligned TRON 2.1
  stable mechanism and independent resource extension.
- Preserve wallet-backed signing, receipt fallback, replay protection, and
  verification/settlement logging through application adapters and Core hooks.
- Return a protocol rejection for incomplete TRON exact authorizations instead
  of an HTTP 500 response.

### Security

- Pin Zod 4.6.6 across the dependency tree to reject oversized constrained
  collections before parsing elements, addressing GHSA-mrhx-c7xc-m3w5.
- Pin Docker and CI to Node.js 24.22.1 for the SDK runtime floor and October 2026 security fixes.
  Require patched Node.js 24/26 release lines for source installations.
- Retain the patched system Brotli requirement and keep dependency auditing separate from image installs.

## [2.2.2] - 2026-10-25

### Security

- Install Debian Bookworm's patched system Brotli in both Docker stages and
  reject builds with libbrotli1 older than 1.0.9-2+deb12u1 (CVE-2026-111497).
- Refresh fast-uri to 3.1.9 and require follow-redirects 1.16.1 or newer.
  Zod-related dependency audit findings remain unresolved pending compatible
  SDK updates; the high-severity CI audit gate remains enabled.

## [2.2.1] - 2026-10-22

### Security

- Pin Docker and CI to Node.js 22.23.4 for the October 2026 security fixes.
  Require patched Node.js release lines for source installations.
- Refresh follow-redirects from 1.16.0 to 1.16.1 to address cross-origin
  credential header leaks (GHSA-q3jh-wrc6-jgq8 and GHSA-8r9p-f939-6h3c).
- Refresh Hono to its patched 4.13.x release for the serveStatic path-decoding
  advisory (GHSA-5r4p-p66f-jhc7).
- Run dependency auditing once as an explicit CI gate with bounded network
  retries, avoiding redundant audit calls during installs and image builds.

## [2.2.0] - 2026-10-13

### Fixed

- Preserve the production 5-second API Key refresh cadence and clarify image
  tag channels, environment-specific log mounts and 1Password runtime tokens.

- Require successful packed Approval confirmation before accepting observed
  allowance and continuing settlement, preventing payment from racing Approval.
  No solidification wait is added.

### Changed

- Remove the unused test image channel; retain dev candidate and versioned
  production image tags.

- Confirm TRON resource execution from successful packed FullNode receipts
  without waiting for solidity before Approval. Keep resource visibility checks,
  solidified inventory/expiry recovery and reclaim ordering protections.

## [2.1.13] - 2026-10-13

### Changed

- Resolve database URLs from `onepassword.database_url` through Connect or
  Service Accounts, retain legacy YAML URLs, and fail startup on secret errors.
  Dev and prod now require the respective 1Password `psql/url` field.

- Restore production PostgreSQL endpoint and 1Password credential references,
  configure the operator-provided Nile sponsoring Owner and permission, fill
  resource limits from dev, normalize TRON network IDs, and align production
  logging with the existing `/app/logs` Docker mount.

### Added

- Multi-network TRC-20 resource sponsoring in one process, with per-network
  configuration, request routing, readiness and recovery. Single-network YAML
  remains supported.
- Three-table PostgreSQL sponsoring ledger with YAML-owned permissions and
  limits, deterministic network/Owner namespaces, and transactional migration
  of the previous five-table ledger. Stop old instances before upgrading.
- Removed the obsolete Python implementation under `legacy/`.
- Accept SDK batch claim/settle/refund requests with a zero management timeout.
- Keep unbroadcast approvals in recovery while awaiting chain expiry, without
  reporting the expected wait as a recovery failure.
- Check consumed Permit2 nonces before settlement and coordinate concurrent
  authorization attempts through PostgreSQL advisory locks.

- Resource sponsoring accepts any valid TRON payment recipient. The legacy
  `resource_sponsoring.pay_to` field is accepted but no longer enforced.
- Optional anonymous Nile sponsorship via `resource_sponsoring.require_api_key: false`.
  Dev opts in; production and omitted settings still require API keys. Other networks cannot opt out.
- Independent Redis/Valkey rate-limit passwords via `RATE_LIMIT_REDIS_PASSWORD` or
  `onepassword.redis_password`, including TLS (`rediss://`) connections.
- 1Password Connect secret resolution for development deployments, selected
  explicitly with `onepassword.mode`, using `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN`.
  Production retains Service Account authentication.
- Optional Nile/Shasta TRC-20 Approval resource sponsoring with restricted Owner
  signing, authenticated admission, durable recovery, and resource accounting.
- SQLite single-instance and shared PostgreSQL sponsorship coordinators, with
  Owner-scoped locking and recovery isolation.

### Changed

- Use published stable SDK releases: x402-core 1.1.1, x402-tron 2.0.0 and
  x402-evm 1.1.1, retaining x402-extensions 1.2.0 and Agent Wallet 3.0.0.
- Upgraded Agent Wallet to 3.0.0.
- Prepared the development and production configs for Nile-only PostgreSQL sponsorship; operators must
  replace the Owner placeholder and provision the restricted signer before
  startup. Other configured payment networks and GasFree remain available.

- Adopted the `develop` integration branch and explicit feature, release, and
  hotfix pull request routes.
- Documented version preparation and test/final Docker image release flows.
- Extended CI governance to `develop` and `main`.
- Required release and test tags to match the service package version before
  publishing a container image.
- Kept automatic Audit disabled by default while preserving authorized manual
  `/audit-pr` requests.
- Limited Audit archives to tracked, non-symbolic-link files.
- Aligned service package metadata with the existing stable `v2.1.0` tag.

Historical changes before this workflow was adopted are recorded in Git tags
and GitHub releases.
