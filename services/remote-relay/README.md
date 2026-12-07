# FreeBuddy Remote Relay Service

Go-based cloud relay server for FreeBuddy remote administration.

## Current Scope

- Protocol v1 validation and bounded Admin/Host WSS routing.
- WeChat `code2Session` admin login, access/refresh session rotation, and logout (`/v1/auth/wechat`, `/v1/auth/refresh`, `/v1/sessions/logout`).
- One-time host pairing & revocation (`/v1/pairings/start`, `/v1/pairings/claim`, `/v1/hosts/revoke`) with per-IP rate limiting (`RATE_LIMIT_*`) and host-per-owner caps (`MAX_HOSTS_PER_OWNER`).
- Production Docker + Caddy deployment artifacts (`deploy/` and `DEPLOYMENT.md`) alongside native local Go startup & self-test entrypoints (`scripts/local-dev.sh` and `cmd/wss-smoke`).
- Zero Business Data Retention: Chat messages, code, terminal input/output, workspace files, and raw secrets are **never** stored or logged.

The remote terminal milestone has been canceled.

## Directory Structure

```text
services/remote-relay/
├── cmd/
│   ├── relay/
│   │   └── main.go              # Application entrypoint & signal handling
│   └── wss-smoke/
│       ├── main.go              # Loopback & TLS route/event verifier
│       └── main_test.go         # Loopback boundary, redirect prohibition & process tests
├── deploy/
│   ├── Caddyfile                # Caddy reverse proxy & TLS configuration (M2 deferred)
│   ├── compose.yaml             # Docker Compose for Relay + Caddy (M2 deferred)
│   ├── deploy_test.go           # Deployment artifact contract tests
│   ├── remote-relay.env.example # Example environment variables
│   ├── validate-artifacts.sh    # Pre-deployment compose/caddy config validator
│   └── verify-data-boundary.sh  # Post-smoke data boundary & zero-retention auditor
├── internal/
│   ├── audit/                   # Structured zero-retention audit logger
│   ├── config/                  # Configuration structure, environment loading, and validation
│   ├── httpapi/                 # HTTP server, middleware, /healthz, /readyz, WSS endpoints
│   ├── protocol/                # Protocol v1 envelope codecs, validation, and signing
│   ├── registry/                # In-memory device/session registry and pending RPC tracker
│   ├── router/                  # Bidirectional frame router and delivery dispatcher
│   ├── safeenv/                 # Secure env opener (O_NOFOLLOW/fstat/0400/0600) & non-executable parser
│   ├── store/                   # SQLite database lifecycle and schema migrations
│   │   └── migrations/          # Embedded SQL migration files
│   └── wsconn/                  # Low-level WebSocket connection wrapper and message pumps
├── scripts/
│   ├── local-dev.sh             # Local start/run/smoke/stop/status/self-test control script
│   └── test-local-dev.sh        # Security invariant & lifecycle test suite
├── .dockerignore
├── .gitignore                   # Ignores .local/, *.db*, *.log, binaries
├── DEPLOYMENT.md
├── Dockerfile
├── go.mod
├── go.sum
└── README.md
```

## Configuration

| Environment Variable | Default | Description |
| -------------------- | ------- | ----------- |
| `LISTEN_ADDR` | `:8080` (or `127.0.0.1:8080` in local script) | Server listen address |
| `PUBLIC_BASE_URL` | `""` | Public HTTPS/WSS URL of the relay |
| `SQLITE_PATH` | `:memory:` (or `.local/relay.db` in local script) | SQLite database file path |
| `WECHAT_APP_ID` | `""` | WeChat Mini Program AppID (Required in production) |
| `WECHAT_APP_SECRET` | `""` | WeChat Mini Program AppSecret (Required in production) |
| `ADMIN_OPENID` | `""` | Administrator WeChat OpenID (Required in production) |
| `TOKEN_HASH_PEPPER` | `""` | Server-side cryptographic salt pepper (min 16 chars) |
| `DEV_AUTH_MODE` | `false` | Enable local dev/mock authentication mode |
| `DEV_AUTH_ADMIN_TOKEN` | `""` | High-entropy dev administrator token (min 32 chars) |
| `DEV_AUTH_HOST_TOKEN` | `""` | High-entropy dev host token (min 32 chars) |
| `DEV_AUTH_HOST_ID` | `host_dev` | Dev host identifier |
| `LOG_LEVEL` | `info` | Logging level (`debug`, `info`, `warn`, `error`) |
| `LOG_FORMAT` | `json` | Logging format (`json`, `text`) |
| `HTTP_READ_TIMEOUT` | `15s` | HTTP server read timeout |
| `HTTP_WRITE_TIMEOUT` | `30s` | HTTP server write timeout |
| `SHUTDOWN_GRACE_PERIOD` | `10s` | Maximum time allowed for graceful shutdown |
| `HEARTBEAT_INTERVAL` | `30s` | Native WebSocket ping interval |
| `HEARTBEAT_TIMEOUT` | `10s` | Native WebSocket pong timeout |
| `TRUST_PROXY` | `false` | Trust reverse-proxy IP headers (`X-Forwarded-For` / `X-Real-IP`); enable behind Caddy/Nginx |
| `RATE_LIMIT_PAIRING_START_PER_MIN` | `20` | Per-IP `/v1/pairings/start` requests per minute (`0` disables) |
| `RATE_LIMIT_PAIRING_CLAIM_PER_MIN` | `30` | Per-IP pairing claim/preview/cancel requests per minute (`0` disables) |
| `RATE_LIMIT_AUTH_PER_MIN` | `30` | Per-IP `/v1/auth/wechat` & `/v1/auth/refresh` requests per minute (`0` disables) |
| `RATE_LIMIT_API_PER_MIN` | `120` | Per-IP general API & WS handshake requests per minute (`0` disables) |
| `MAX_WS_CONNS_PER_IP` | `32` | Max concurrent WebSocket connections per client IP (`0` disables) |
| `MAX_TOTAL_WS_CONNS` | `4096` | Max total concurrent WebSocket connections across the server (`0` disables) |
| `MAX_HOSTS_PER_OWNER` | `20` | Max active paired computers per account (`0` disables) |
| `PAIRING_GC_INTERVAL` | `10m` | Interval for cleaning up expired unclaimed pairings (`0` disables) |
| `PAIRING_RETENTION` | `1h` | Grace period after `expires_at` before unclaimed pairings are deleted |

## Local Native Go Startup & Self-Test

You can run and test the Relay server natively without Docker or Caddy.

### Security Invariants for Local Dev

1. **Non-Executable Whitelist Parsing**: `dev.env` is **never** sourced or evaluated (`source` and `eval` are strictly forbidden). Variables are parsed line-by-line using non-executable whitelist matching, ensuring that shell command substitution `$(...)`, backticks, and redirection cannot be executed.
2. **Strict File Permissions & TOCTOU Protection**: All environment files strictly reject symbolic links, non-regular files, files not owned by the current user, and any group/world permissions. Permissions must be strictly `0400` or `0600`. File descriptors are opened with `O_NOFOLLOW` and verified via `fstat` to prevent TOCTOU replacement races.
3. **Loopback Binding Invariant**: Local Relay binding is strictly forced to `127.0.0.1`. Attempts to override `LISTEN_ADDR` to `0.0.0.0`, `:8080`, `localhost`, or non-loopback IPs via ambient environment or `dev.env` are strictly rejected.
4. **PID Identity Binding & Anti-Reuse**: Startup captures and records process identity (start timestamp `lstart` and command binary) alongside the PID. Prior to any signal in `stop`, process identity is re-verified to prevent killing unrelated processes during PID reuse. Forged or mismatched PID files are rejected without signalling.
5. **Deterministic Lifecycle Cleanup**: `self-test` failure, SIGINT, SIGTERM, or script exit guarantees clean termination of child processes spawned during that run only. Startup healthcheck timeout also cleans up failed child processes. Pre-existing Relay servers are detected, verified, and preserved untouched.
6. **Zero Secret Exposure**: Tokens are never printed in stdout/stderr, never passed in process argv (invisible in `ps`), and redacted as `[REDACTED]` in error messages.

### Reproducible Commands

From any directory (the script automatically resolves paths relative to repository structure):

```bash
# 1. Full lifecycle self-test (start -> smoke [1000 events + RPC] -> verify data boundary -> stop)
./services/remote-relay/scripts/local-dev.sh self-test

# 2. Run automated security invariant & lifecycle test suite (6 scenarios)
./services/remote-relay/scripts/test-local-dev.sh

# 3. Start Relay server in background (127.0.0.1:8080)
./services/remote-relay/scripts/local-dev.sh start

# 4. Check health and ready status
./services/remote-relay/scripts/local-dev.sh status

# 5. Run end-to-end smoke verification (healthz, readyz, RPC roundtrip, 1000 ordered events with sentinel)
./services/remote-relay/scripts/local-dev.sh smoke

# 6. Verify zero data retention in SQLite and logs
./services/remote-relay/scripts/local-dev.sh verify-data-boundary

# 7. Graceful shutdown (SIGTERM)
./services/remote-relay/scripts/local-dev.sh stop

# 8. Foreground long-running execution (Ctrl+C to stop)
./services/remote-relay/scripts/local-dev.sh run
```

## Unit & Integration Testing

Run all package tests:
```bash
go test -v ./...
```

Run race detector and vetting:
```bash
go test -race ./...
go vet ./...
```

## M1 Formal Acceptance Evidence & Verification Scope

This section formally records the M1 acceptance criteria, verification evidence, and boundary adherence per Master Plan (`docs/plans/2026-09-01-001-remote-admin-control-master-plan.md`) and Relay Implementation Plan (`docs/plans/2026-09-01-003-remote-admin-relay-server-plan.md`).

### Verification Scope & Boundaries (M1 Minimal Closed Loop)

- **Included in M1**:
  - Explicit DEV temporary tokens (`DEV_AUTH_MODE=true`, `DEV_AUTH_ADMIN_TOKEN`, `DEV_AUTH_HOST_TOKEN`, `DEV_AUTH_HOST_ID`).
  - Production fail-closed validation (`DEV_AUTH_MODE=false` requires valid WeChat secrets & pepper; dev tokens prohibited).
  - Single protocol authority: consumes `protocol/remote/v1` schema and fixtures; no invented fields; strict validation rejecting unknown fields and prohibited paths (e.g., `cwd`).
  - Two simulated WebSocket clients (Admin and Host) over loopback WSS/WS proving bidirectional request / response / event routing.
  - Stress testing with 1,000 strictly ordered events (`seq: 1..1000`) without drop or reorder.
  - RPC timeout handling (returns `rpc_timeout`, purges pending map).
  - Host/Admin disconnection handling and active pending cleanup.
  - Slow consumer isolation (slow client send-queue saturation drops only the slow consumer with `backpressure`, preserving healthy peers).
  - Bounded memory structures (per-connection `MaxSendQueueSize`, bounded frame sizes up to 256 KiB, bounded pending map).
  - Native heartbeat ping/pong and graceful draining shutdown (`server.draining`, WS explicit closure, HTTP server shutdown).
  - Strict zero-retention verification for SQLite database and logs (no chat, code, terminal chunks, raw tokens, or payload markers).
- **Explicitly Deferred (Non-M1)**:
  - Real WeChat `code2Session` authentication (M4).
  - Host pairing lifecycle and challenge signing persistence (M3).
  - Public CVM Docker & Caddy TLS deployment (M2).

### Acceptance Test Execution Evidence

1. `go test -count=1 ./...` — 100% pass across all packages (`cmd/wss-smoke`, `deploy`, `internal/config`, `internal/httpapi`, `internal/protocol`, `internal/registry`, `internal/router`, `internal/safeenv`, `internal/store`, `internal/wsconn`).
2. `go test -race -count=1 ./...` — 100% pass with zero data race warnings under Go race detector.
3. `go vet ./...` — clean exit with zero warnings.
4. `./services/remote-relay/scripts/local-dev.sh self-test` — complete native startup, 1000-event smoke run, and zero-retention data boundary audit passed.
5. `./services/remote-relay/scripts/test-local-dev.sh` — all 10 security invariant and lifecycle tests passed.

## Public CVM Deployment (Deferred)

Public M2 CVM deployment is deferred. Pre-existing Docker Compose, Caddy configuration, and deployment documentation remain archived in [`DEPLOYMENT.md`](./DEPLOYMENT.md) and `deploy/` for future reference when public CVM rollout is resumed.
