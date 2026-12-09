# Backend Template

NestJS backend project template. HTTP kernel is **Fastify** (`@nestjs/platform-fastify`), not Express — use Fastify plugins and types (`NestFastifyApplication`, `app.register(...)`) in `src/main.ts`. Compression (`@fastify/compress`) and cookies (`@fastify/cookie`) are already registered.

## Scripts

```bash
npm run start:dev    # Development with hot reload
npm run start:prod   # Production
npm run build        # Build
npm run lint         # Lint & fix
npm run test         # Unit tests (coverage-gated with test:cov)
npm run test:e2e     # Builds, then runs the e2e suite (needs Postgres + S3, see below)
```

## Project Structure

```
src/
├── core/
│   ├── config/      # App configuration (env variables, validated with Zod)
│   ├── database/    # Prisma client + PostgreSQL connection
│   ├── health/      # Health check endpoints
│   ├── storage/     # S3-compatible object storage (MinIO locally)
│   └── app/         # Root module
├── generated/       # Prisma client output (generated, gitignored)
├── modules/         # Feature modules
└── main.ts          # Entry point

prisma/
├── schema.prisma    # Data model + generator/datasource config
└── migrations/      # Prisma migration history
```

## Database

PostgreSQL and Prisma are already wired in. Use them for new modules — no extra setup.

- **Local Postgres:** `docker compose up -d` (image and credentials from `.env` / `.env.example`)
- **Connection:** `PrismaService` (`src/core/database`) extends `PrismaClient` and is provided by the global `DatabaseModule`. Inject it wherever you need the database.
- **Connection URL:** read from `DATABASE_URL` via `prisma.config.ts` (CLI) and `ConfigService` (runtime) — Prisma 7 no longer reads a `url` from `schema.prisma`.
- **Models:** define them in `prisma/schema.prisma`, then run `npm run prisma:generate` to regenerate the client into `src/generated/prisma`.

```bash
npm run prisma:generate   # Regenerate the client after editing schema.prisma
npm run migrate:dev       # Create + apply a migration in development
npm run migrate:deploy    # Apply pending migrations (CI/production)
npm run migrate:reset     # Drop and recreate the dev database
npm run studio             # Open Prisma Studio
```

## File Storage

Object storage is behind `StorageService` (`src/core/storage`) — an S3-compatible client (`@aws-sdk/client-s3`) that works against any S3-compatible backend by changing env vars, no code changes.

- **Local:** `docker compose up -d` also starts a MinIO container (S3-compatible, console at `http://localhost:9001`). The configured bucket is created automatically on app startup if it doesn't exist.
- **Production:** point `STORAGE_ENDPOINT`/`STORAGE_REGION`/`STORAGE_BUCKET`/credentials at a real provider (AWS S3, DigitalOcean Spaces, Cloudflare R2, ...).
- **Usage:** inject `StorageService` and call `upload(key, body, contentType)`, `download(key)` (returns a `Readable`), `delete(key)`.

## Authentication

JWT-based, cookie-only (no tokens in response bodies). `AuthModule` (`src/modules/auth`) exposes:

- `POST /auth/register`, `POST /auth/login` — issue `access_token` (15m) + `refresh_token` (30d) as `httpOnly` cookies. Passwords are hashed with `argon2id`.
- `POST /auth/refresh` — rotates both cookies from a valid refresh token.
- `POST /auth/logout` — clears both cookies. Refresh tokens aren't stored server-side (per spec), so this is the only way to end a session early.
- `GET /auth/me` — example of a route guarded by `JwtAuthGuard`; apply it to any route that needs an authenticated user (`req.user` is `{ id, email }`).

Registration/login email confirmation (OTP or magic link) is optional (`REGISTRATION_EMAIL_CONFIRMATION_ENABLED`, `LOGIN_EMAIL_CONFIRMATION_ENABLED`). Magic links are `GET` URLs that only render an inert page; its button `POST`s the token to the same path, so mail scanners and prefetchers cannot trigger anything.

State-changing requests that carry cookies must come from an allowed origin (`CORS_ALLOWED_ORIGINS` + `APP_BASE_URL`): `CsrfGuard` checks `Origin`/`Referer` and answers 403 otherwise. Non-browser clients without cookies are unaffected. A request that carries an `access_token`/`refresh_token` cookie but **no** `Origin` and no parseable `Referer` is always a 403 (browsers send one on every cross-site unsafe request, so its absence on a cookie request is treated as hostile). Cookie-holding non-browser clients (a CLI replaying cookies, server-side proxies, some webviews) must therefore send an `Origin` header equal to `APP_BASE_URL` or an entry of `CORS_ALLOWED_ORIGINS`; sending the cookies is what makes the check apply.

Request bodies are validated with Zod via `ZodValidationPipe` (`src/core/validation`) — apply it per-param: `@Body(new ZodValidationPipe(someSchema)) dto: SomeDto`.

## Operations

- **Reverse proxy:** set `TRUST_PROXY` to the **exact number of proxies in front of the app** (e.g. `1`), or to their IPs/CIDRs, so throttling keys on the real client IP. The hop count must equal the proxy chain length: too small and every client shares the proxy's bucket, too large and clients pick their own IP by sending `X-Forwarded-For`. `TRUST_PROXY=true` trusts every hop and is rejected when `NODE_ENV=production`. With `TRUST_PROXY` unset the app logs a warning when it sees `X-Forwarded-For` (it is ignored).
- **Throttling:** `REDIS_URL` makes counters shared across instances (docker-compose starts Redis on host port 6380); without it each instance counts alone. A Redis outage never fails requests: errors are logged and the hit is counted in memory on that instance until Redis returns (Redis commands time out after 200ms and are not queued). `/health` is never throttled; limits come from `THROTTLE_*` / `SENSITIVE_THROTTLE_*`.
- **Logs:** JSON (pino), one line per request with `trace_id`; `Authorization`, cookies and `Set-Cookie` are redacted. The request id (also `traceId` in error bodies) is `X-Request-Id`, else the W3C `traceparent` trace id.
- **Tracing & metrics:** `OTEL_ENABLED=true` exports OTLP traces (HTTP, Fastify, Postgres, AWS SDK) and metrics (HTTP latency, `conversion.duration`, `conversion.count`) to `OTEL_EXPORTER_OTLP_ENDPOINT`. docker-compose runs a collector (`otel/collector-config.yaml`) that prints what it receives; point its exporters at your backend.
- **Conversion limits:** uploads are streamed and cut off at the per-format limit (`CONVERT_MAX_SIZE_*`, `IMAGE_MAX_SIZE_*`); conversions run on a bounded worker pool (`CONVERT_POOL_SIZE`, `CONVERT_QUEUE_LIMIT`, `CONVERT_WORKER_MAX_MEMORY_MB`); SVGs pass a namespace-aware element/attribute allowlist (no external `href`/`url()`, CSS escapes, `@import`, scripts or entities; editor namespaces from Inkscape/Illustrator, `<switch>`, `<a>` web links, a bare `DOCTYPE` and `data:` PNG/JPEG/GIF/WebP images are accepted; `<use>` expansion is capped) and are then rasterised in a short-lived child process that is `SIGKILL`ed at `CONVERT_TIMEOUT_SECONDS` (sharp's own timeout cannot interrupt a single filter primitive), at most `CONVERT_POOL_SIZE` at a time, with `CONVERT_QUEUE_LIMIT` waiting and `503 conversion_busy` beyond that; an SVG whose declared size exceeds `IMAGE_MAX_RASTER_WIDTH`x`IMAGE_MAX_RASTER_HEIGHT` is a 400. `save=true` results go through a database outbox and are uploaded by a retrying worker (`saveState` on history rows: `PENDING` -> `SAVED`/`FAILED`).
- **RBAC grants:** a grant allows exactly the actions it lists. `POST/PUT /admin/rbac/grants` need a non-empty `actions` list or an explicit `"all": true`, which is written out as the permission's current actions; an empty list is a 400 and a grant row with no actions allows nothing. Adding an action to a permission never widens an existing grant. Migration `20261208120000_rbac_explicit_grant_actions` rewrites legacy empty grants to explicit rows and bumps the policy version. `deleteRole`, the seed and every other admin-removing operation share one advisory lock (waits up to 10s, transactions up to 30s); the seed refuses to promote a BLOCKED/DELETING/DELETED `BOOTSTRAP_ADMIN_EMAIL` account.
- **Shutdown:** `SIGTERM`/`SIGINT` run Nest's shutdown hooks (HTTP server, Redis, pools, SVG children), flush OpenTelemetry, then the process exits. Numeric environment variables must be positive integers (`CONVERT_POOL_SIZE` may be 0 = auto); an empty or non-numeric value fails startup, and `RBAC_POLICY_MAX_STALE_SECONDS` must exceed `RBAC_POLICY_POLL_SECONDS`.
- **Migrations on large databases:** see [docs/migration-runbook.md](docs/migration-runbook.md) (PostgreSQL >= 13, `pg_trgm`, batched avatar reset, `CREATE INDEX CONCURRENTLY`, tested rolling expand/backfill/contract SQL).
- **Dependency timeouts:** the object store is called with `STORAGE_CONNECT_TIMEOUT_MS` (5s) / `STORAGE_REQUEST_TIMEOUT_MS` (30s) and SMTP with `SMTP_TIMEOUT_MS` (10s) for connect, greeting and each silence; a stalled dependency fails the request (or backs the job off) instead of hanging it. A confirmation mail that cannot be sent discards its challenge, so the user can retry immediately instead of waiting out the 60s resend cooldown.
- **Saved results:** if a `save=true` conversion succeeds but its history row / outbox entry cannot be written, the response carries `X-Save-Accepted: false`. `IMAGE_CONVERT_CONCURRENCY` (default 4) bounds PNG/JPEG conversions in memory at once; beyond it and `CONVERT_QUEUE_LIMIT` waiters the answer is `503 conversion_busy`. Prisma errors are logged by class and code only (their messages embed query arguments).
- **Load testing:** `npm run load` (see [docs/load-testing.md](docs/load-testing.md)).
- **Full stack in Docker:** `docker compose --profile app up --build` (migrate + seed, then the backend).

## Testing

- Unit: `npm test` (Jest, no external services).
- E2E: `npm run test:e2e` boots the real app with Fastify `inject` against real PostgreSQL and S3 (`node:test` over `dist/`, because Prisma's WASM runtime cannot load inside Jest's VM). Start `docker compose up -d postgres minio`, apply migrations (`npx prisma migrate deploy`) and export `DATABASE_URL` (and `STORAGE_*` if not the defaults); the suite seeds RBAC itself. CI runs it in the `e2e` job.

## Libraries

| Purpose       | Library                  |
|---------------|--------------------------|
| HTTP          | Fastify (`@nestjs/platform-fastify`) |
| Validation    | Zod                      |
| ORM           | Prisma (`@prisma/client`, driver adapter `@prisma/adapter-pg`) |
| Database      | PostgreSQL (`pg`, via `@prisma/adapter-pg`) |
| File storage  | S3-compatible (`@aws-sdk/client-s3`), MinIO locally |
| Auth          | `@nestjs/jwt` + `argon2` (password hashing) |
| Conversion    | `piscina` worker pool, `sharp`, `fast-xml-parser` |
| Throttling    | `@nestjs/throttler` + Redis (`@nest-lab/throttler-storage-redis`) |
| Observability | OpenTelemetry SDK, `nestjs-pino` |

## Core Modules

| Purpose       | Module           |
|---------------|-----------------|
| Configuration | `ConfigModule`  |
| Database      | `DatabaseModule` |
| Health Check  | `HealthModule`  |
| File Storage  | `StorageModule` |
| Authentication | `AuthModule` (`src/modules/auth`) |

## Adding a Module

```bash
nest generate module <name>
nest generate controller <name>
nest generate service <name>
```

## Code Style

- Use `@` aliases for imports (e.g., `@config/config.service`)
- Run `npm run format` before committing
- Follow NestJS module pattern
