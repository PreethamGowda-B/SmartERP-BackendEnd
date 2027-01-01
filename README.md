# SmartERP — Backend API

**Multi-tenant ERP for service-based businesses and industrial operations.**

[![Node.js](https://img.shields.io/badge/Node.js-20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15%2B-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/Redis-BullMQ-DC382D?logo=redis&logoColor=white)](https://redis.io/)

[SmartERP website](https://prozync.in) · [Next.js frontend](https://github.com/PreethamGowda-B/SmartERP-FrontEnd) · [Design documentation](docs/SMARTERP_BACKEND_AND_FRONTEND_ARCHITECTURE.md)

SmartERP is designed around a single operational workflow: a company receives a customer request, prepares a quotation, assigns a job, records the work and materials consumed, and issues an invoice when the required completion evidence is present. The Express API connects these workflows to people management, inventory, finance, customer service, and an AI assistant.

The repository contains the backend source, SQL migrations, background processing, and automated regression tests. The hosted product is under active development. Documentation describes source capabilities; it does not certify that every feature, integration or migration is enabled in a running environment.

## Architecture

```mermaid
flowchart LR
    Client["Next.js portals<br/>Owner, HR, Employee, Customer, Super Admin"]
    API["Express REST API<br/>/api/v1 and /api"]
    Auth["Authentication, role checks<br/>and plan entitlements"]
    Domain["Domain routes and services"]
    Tenant["Company-scoped database layer"]
    PG[("PostgreSQL<br/>transactions and row-level policies")]
    Redis[("Redis<br/>cache, rate limits, BullMQ")]
    Workers["Background workers<br/>and scheduled tasks"]
    AI["AI context, planner, tools<br/>and provider adapters"]
    External["Configured integrations<br/>payments, email, storage, push"]

    Client --> API
    API --> Auth --> Domain
    Domain --> Tenant --> PG
    Auth --> Redis
    Domain --> Redis
    Redis --> Workers
    Workers --> Tenant
    Workers --> External
    Domain --> External
    Domain --> AI
    AI --> Tenant
```

| Component | Technology | Responsibility |
|---|---|---|
| HTTP service | Node.js, Express, JavaScript | Versioned REST routes, validation, security middleware |
| Relational data | PostgreSQL, `pg` connection pool | Tenanted records, transactions, policies, migration history |
| Distributed operations | Redis / ioredis, BullMQ, node-cron | Sliding-window limits, invalidation, notifications, audit and webhook jobs |
| Auth | JWT, bcrypt, Passport Google OAuth | Token lifecycle, account verification, sign-in and permissions |
| AI | Groq SDK, Gemini adapter, repository-local ReAct engine | Context selection, controlled tool use and model routing |
| Integrations | Razorpay, Cloudinary, Resend, Firebase Admin | Payments, document/media storage, transactional email and push |
| Operations | Docker, Sentry, GitHub Actions | Non-root container, error telemetry and CI |

See [package.json](package.json) and [package-lock.json](package-lock.json) for the actual dependencies; the Dockerfile and CI workflow target Node 20.

## Business workflows

| Domain | Source capabilities |
|---|---|
| Service operations | Customer records, quotation revisions and approval, job assignments, proof of work, customer acknowledgement, invoice readiness |
| Job costs and inventory | Material requests, purchase review, stock reservation, partial consumption/release and actual job cost ledger |
| People operations | Employee profiles, HR, attendance, company-specific policy, leave, payroll and operational notifications |
| Finance | GST invoicing, payment records, idempotency safeguards, accounts-receivable collections and reporting |
| Industrial workflows | CNC machine records, manufacturing requests, work orders, production inspection and dispatch |
| Customer portal | Service requests, job history, messaging, manufacturing requests, machine and document records |
| SaaS administration | Company and account management, subscription entitlements, support and operational telemetry |

The server, not the client, decides whether a feature is available and whether a user can access a record. Access depends on the authenticated role, company, record ownership and the configured plan (see [subscription catalog](services/subscriptionCatalog.js) and [plan middleware](middleware/planMiddleware.js)).

### From quotation to reviewed job cost

```mermaid
flowchart TD
    Customer["Customer / service request"] --> Quote["Draft, revise and send quotation"]
    Quote --> Approved["Record quotation approval"]
    Approved --> Job["Create one linked job"]
    Job --> Materials["Material request, reserve and consume"]
    Job --> Completion["Proof of work and versioned closeout"]
    Materials --> Completion
    Completion --> Signoff["Acknowledgement / review"]
    Signoff --> Invoice["Invoice and payment records"]
    Materials --> Costs["Actual material, labour, travel and overhead"]
    Completion --> Costs
    Costs --> Review["Reviewed job contribution"]
```

Read the implementation notes for [quotations](docs/operations/SMARTERP_QUOTATION_WORKFLOW_PHASE2.md), [service closeout](docs/operations/SMARTERP_SERVICE_CLOSEOUT_PHASE3.md), [material allocations](docs/operations/SMARTERP_JOB_MATERIALS_PHASE4.md) and [actual job costing](docs/operations/SMARTERP_JOB_COSTING_PHASE5.md). These notes preserve the implementation and historical test context rather than acting as a blanket release certification.

## Authentication and tenant isolation

The staff and customer authentication domains are deliberately separated. Sign-in supports password credentials and Google OAuth where configured. The token flow uses short-lived access JWTs and rotated refresh tokens; staff and customer browser sessions use HttpOnly token cookies, with secure cookie settings for HTTPS. Refresh tokens are hashed on new issuance, and rotation/revocation, reuse detection and session activity are tracked. Existing legacy sessions may be supported during migration.

```mermaid
sequenceDiagram
    participant B as Portal
    participant A as Auth middleware
    participant DB as Account and membership store
    participant T as Tenant context
    participant R as Protected route
    participant P as PostgreSQL

    B->>A: Request with session access token
    A->>A: Verify JWT and token domain
    A->>DB: Revalidate active account and membership
    DB-->>A: Current role and company
    A->>T: Bind authenticated identity
    T->>R: Request-scoped tenant context
    R->>R: Role, ownership and plan checks
    R->>P: Scoped transaction using app database role
    P-->>R: Policy-filtered rows
    R-->>B: Authorized response
```

[Authentication middleware](middleware/authMiddleware.js) checks the persisted role and membership, rather than relying on stale token claims. [Tenant middleware](middleware/tenantContext.js) rejects conflicting company IDs and carries identity through AsyncLocalStorage. [The database adapter](db.js) applies the validated context inside transactions and selects the restricted application or platform-administration database role. PostgreSQL RLS is an additional boundary for protected tables; application-level filters and route authorization remain essential.

Platform administration is a separate authorization path, and privileged maintenance/identity lookup is explicit server-side work. Missing tenant identity is not an invitation to bypass policies. The actual database roles, grants and migration state must be validated before releasing any environment containing real customer data.

## AI assistant

The assistant combines deterministic fast paths for common business queries and a ReAct-style planner for controlled ERP tools. Available provider adapters and the model registry support configured Groq and Gemini connections. Request checks cover role and plan access, prompt validation, business-data scope, model/credit availability and confirmation before protected state-changing actions.

- [AI routes](routes/ai.routes.js): agent, SSE streaming, confirmed actions and usage/audit interfaces.
- [AI components](ai/): prompt security, context, planner, provider registry and domain plugins (jobs, attendance, inventory, finance and more).
- [AI persistence](routes/aiPersistence.routes.js): conversation and document access, server-owned history, document search and lifecycle checks gated by configuration and schema readiness.

```mermaid
flowchart LR
    Q["Authenticated assistant request"] --> Guard["Prompt / role / plan checks"]
    Guard --> Context["Scoped business context"]
    Context --> Planner["Fast path or ReAct planner"]
    Planner --> Models["Configured model provider"]
    Planner --> Tools["Permission-checked ERP tools"]
    Tools --> DB[("Tenanted business data")]
    Tools --> Approval["Approval for protected writes"]
    Approval --> DB
    Planner --> Reply["Response or SSE events"]
```

Conversation persistence and document retrieval require their controlled database migrations, configuration and retention controls. Provider availability and integration-specific behavior depend on credentials and runtime configuration. CNC diagnostic guidance and AI-suggested business actions are not a substitute for verified manufacturer documentation or human confirmation.

Further reading: [AI implementation tracker](docs/ai/PRODUCTION_IMPLEMENTATION_TRACKER.md), [AI security matrix](docs/ai/SECURITY_MATRIX.md) and [isolated PostgreSQL lifecycle test plan](docs/security/AI_RLS_ISOLATED_POSTGRES_TEST_PLAN.md).

## API map

The primary mount is `/api/v1`, with compatibility routes under `/api`. This is a selected source map, not an exhaustive OpenAPI contract. The route files define methods, payloads and access rules.

| Example method / path (relative to `/api/v1`) | Implementation |
|---|---|
| `GET /health`, `GET /ping` | [server.js](server.js) — database readiness and basic liveness |
| `POST /auth/login`, `POST /auth/refresh`, `GET /auth/me` | [routes/auth.js](routes/auth.js) |
| `GET /quotations`, `POST /quotations/:id/approve` | [routes/quotations.js](routes/quotations.js) |
| `/jobs` | [routes/jobs.js](routes/jobs.js), [routes/proofOfWork.js](routes/proofOfWork.js) |
| `/attendance`, `/payroll` | [routes/attendance.js](routes/attendance.js), [routes/payroll.js](routes/payroll.js) |
| `/inventory`, `/material-requests` | [routes/inventory.js](routes/inventory.js), [routes/materialRequests.js](routes/materialRequests.js) |
| `/invoices`, `/payments` | [routes/invoices.js](routes/invoices.js), [routes/payments.js](routes/payments.js) |
| `/production`, `/machines` | [routes/production.js](routes/production.js), [routes/machines.js](routes/machines.js) |
| `/customer` | [routes/customer/index.js](routes/customer/index.js) |
| `POST /ai/agent`, `POST /ai/agent/stream`, `POST /ai/confirm-action` | [routes/ai.routes.js](routes/ai.routes.js) |
| `GET /ai/capabilities`, `/ai/conversations`, `/ai/documents` | [routes/aiPersistence.routes.js](routes/aiPersistence.routes.js) |
| `/admin` | [routes/admin.js](routes/admin.js), restricted platform administration |

## Repository structure

```text
SmartERP-BackendEnd/
├── server.js           # Express setup, router mounts, startup and shutdown
├── db.js               # Transaction-scoped tenant context and database adapter
├── db-base.js          # PostgreSQL pool and connection configuration
├── routes/             # Business endpoints, customer portal and webhooks
├── middleware/         # Authentication, RBAC, context and entitlement checks
├── controllers/        # Request orchestration
├── services/           # Business and integration logic
├── ai/                 # Planner, model providers, plugins and retrieval
├── jobs/               # BullMQ processing and scheduled operations
├── migrations/         # Forward SQL migrations and controlled runners
├── tests/              # Unit, authorization, tenancy and workflow regression tests
├── docs/               # Architecture, operational and security evidence
├── .github/workflows/  # CI workflow
├── schema.sql          # Initial schema (not a complete release baseline)
└── Dockerfile          # Multi-stage production container
```

## Local development

### Prerequisites

- Node.js 20 (same major version as CI and the container), npm and Git.
- A disposable PostgreSQL 15+ database and Redis server reachable only from the development environment.
- Fresh credentials for the local database, Redis and JWT signing. Do not copy production connection strings or keys into a developer setup.

```bash
git clone https://github.com/PreethamGowda-B/SmartERP-BackendEnd.git
cd SmartERP-BackendEnd
npm ci
cp .env.example .env
```

Edit the local `.env` using fresh credentials. For example, set `PORT=4000`, `NODE_ENV=development` and use a loopback origin matching the frontend. The database migration and role preparation below is required before using protected ERP routes. Do not treat successful process startup as confirmation of a release-ready schema.

### Configuration

Use [`.env.example`](.env.example) for configuration names. The production validator in [utils/envValidator.js](utils/envValidator.js) checks required database, Redis and JWT settings. Keep integration settings unset unless you intend to exercise that integration in a sandbox.

| Area | Environment variable names |
|---|---|
| Core | `NODE_ENV`, `PORT`, `DATABASE_URL`, `DB_SSL`, `REDIS_URL` |
| Auth and browser origins | `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CUSTOMER_JWT_SECRET`, `FRONTEND_ORIGIN`, `CUSTOMER_PORTAL_ORIGIN`, `SUPERADMIN_FRONTEND_ORIGIN` |
| OAuth | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| Email and push | `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `FIREBASE_SERVICE_ACCOUNT` (or the individual Firebase variables from the example) |
| Storage and payments | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` |
| AI | `AI_PROVIDER`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `AI_AUDIT_HMAC_SECRET`, `AI_PERSISTENCE_ENABLED` and applicable retention variables |
| Operations | `SENTRY_DSN`, `WEB_CONCURRENCY`, `DB_POOL_MAX` |

Generate independent secrets locally (at least 32 characters for production access/refresh signing) and store production secrets outside Git. Browser origins, callback endpoints and cookie behavior must agree with your environment's HTTPS and CORS configuration.

### Database and migrations

The [initial schema](schema.sql) and [schema updates](migrations/schema_updates.sql) establish a starting point, not the entire modern release schema. On a freshly created **disposable** local database, a developer can begin with the initial schema via PostgreSQL's client (replace the local database name if needed):

```bash
psql -d smarterp_dev -v ON_ERROR_STOP=1 -f schema.sql
```

Provision and verify the required restricted database roles and policies, review migration prerequisites, and apply the appropriate release-specific forward migrations before testing business routes. Do not execute every SQL file alphabetically: support scripts, proposed migrations, rollback files and controlled migrations have different purposes.

The [forward migration runner](migrations/forwardMigrationRunner.js) tracks applied migration checksums. Its command `npm run migrate` only executes the defined startup-safe subset; controlled migrations are intentionally excluded. Newer quotation, closeout, inventory allocation and job costing changes are represented by migrations 062–065 and need the controlled preflight. Historical migrations must remain immutable after rollout.

Use the [phase 6 isolated rehearsal](docs/operations/SMARTERP_RELEASE_REHEARSAL_PHASE6.md), [phase 7 release preflight](docs/operations/SMARTERP_RELEASE_PREFLIGHT_PHASE7.md), [subscription runbook](docs/operations/subscription-migration-037-runbook.md), [invoice payment rollout](docs/operations/payment-idempotency-039-rollout.md) and [AI migration guide](docs/operations/SMARTERP_AI_RLS_MIGRATION_044_045_MANUAL_GUIDE.md) to establish the relevant baseline. The repository does not currently provide a single verified clean-install command covering every migration and integration.

### Start the API

Once the local environment and database baseline are ready:

```bash
npm run dev
# Default API port is 4000; PORT can override it.
curl http://localhost:4000/ping
curl http://localhost:4000/health
```

`/ping` is a liveness response; `/health` checks database connectivity. If browser access fails locally, verify the origin allowlist, the frontend API environment and cookie/security settings rather than disabling authentication. The supplied Docker Compose file is a development scaffold: its backend command references a helper not tracked here and is not a verified turnkey local stack. Prefer the explicit steps until that scaffold is repaired.

## Background processing and integrations

[Queue definitions](utils/queue.js) and [workers](jobs/workers.js) handle notification tasks, audit events and webhook retries using Redis and BullMQ. Scheduled work is separate from the request lifecycle. The [background worker policy](utils/backgroundWorkerPolicy.js) ensures only the designated worker in a production cluster owns scheduled jobs; single-service development behavior is configuration-dependent.

Transactional email, Firebase notifications, Cloudinary storage and Razorpay payment flows each require separately configured integration credentials. Use sandbox or synthetic records to verify them. [Operational notification notes](docs/operations/OPERATIONAL_NOTIFICATIONS.md) document company-timing reminders and role-targeted events.

## Test and verification

```bash
npm test
npm run test:all
npm run test:rls
npm audit --omit=dev
```

The scripts in [package.json](package.json) use Node's built-in test runner. `npm test` runs the core unit suite; the full suite includes authorization, workflow, migrations and other integration checks. RLS and selected SQL integrations need a genuinely isolated database and the disposable-database guard's explicit opt-in (`SMARTERP_DISPOSABLE_TEST_DB=true`, `TEST_DATABASE_URL` and the corresponding test identity settings). Read [the test database guard](tests/helpers/disposableDatabaseGuard.js) before using these checks. Some suites require specific fixture modules; skipped integration tests are not passing integration tests.

The [Backend CI workflow](.github/workflows/ci.yml) runs the unit suite and dependency advisory audit. Main-branch smoke tests target the configured API after deployment. Use synthetic credentials and obtain approval before running any live authenticated smoke test or business mutation.

For release evidence, use the [isolated browser acceptance notes](docs/operations/SMARTERP_BROWSER_ACCEPTANCE_PHASE7.md) and current staging results. Do not infer current production tests, integration success or universal security from older evidence.

## Deployment and maintenance

The [Dockerfile](Dockerfile) uses a multi-stage Node 20 build, installs production dependencies and runs the service as a non-root user. A configured deployment platform such as Render supplies the runtime environment, database/Redis access and health checks; the frontend is deployed separately. The API supports clustered workers, graceful shutdown and Sentry integration where configured.

**Release checklist:** confirm schema baseline and backup/restore plan; run the isolated regression suite; validate tenant and role boundaries with two synthetic companies; test configured integrations independently; check liveness and database connectivity; monitor the release using approved operational procedures. Never enable startup maintenance or execute controlled migrations on a shared database without review.

## Security and limitations

- Keep the least-privilege database roles, tenant-scoped access and current membership checks in place. Never bypass authorization in the client for convenience.
- Verify configuration-dependent webhook, OAuth, email, AI, Chrome/push and payment paths individually in a staging or sandbox account.
- Local setup and deployment are separate verification tasks. The current Docker Compose scaffold and migration bootstrap need further integration work before claiming one-command development.
- Dependency audits and source checks are necessary but are not security certification. Review current dependency advisories, add integration coverage for critical changes, and disclose findings privately following [SECURITY.md](SECURITY.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) for branch conventions, immutable migrations and test expectations. Keep source and infrastructure changes scoped; never include user data or credentials in a commit, public issue, screenshot or test fixture.

Built and maintained by [Preetham Gowda B](https://github.com/PreethamGowda-B) as part of [SmartERP / Prozync Innovations](https://prozync.in). This repository is public for engineering review; no open-source license file is included in the inspected source.
