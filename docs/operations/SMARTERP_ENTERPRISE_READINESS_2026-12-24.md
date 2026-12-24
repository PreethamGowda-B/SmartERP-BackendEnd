# SmartERP enterprise readiness — 24 December 2026

## Evidence and release status

This review covers the Windows frontend and backend checkouts. At review time GitHub main matched local main: frontend 855a451f, backend 5834932c. The only local branch not ancestral to main in each repo was chore/deps-security-update. The public website and API ping/health returned HTTP 200 (the API's first check did not succeed; subsequent checks did). Reachability does not establish version, migrations, authorization or business workflow correctness.

Phase 1 changes are on local review branches smart/enterprise-readiness-phase1 in both repositories. No production deployment, database migration, customer transaction or bulk data modification was performed.

## Existing product inventory (source presence, not production certification)

- Five portals: Owner, HR, Employee, Customer, Super Admin; backend has authentication, account/session, company, subscription, super admin and security management.
- Service operations: jobs, customer requests and approvals, quotations, proof of work, machine registry, warranties, SLA, remote support, routing and CNC command center.
- Manufacturing: production and dispatch, manufacturing requests, work/material purchase requests and inventory stock transaction history.
- Workforce: employee records, attendance, payroll, leave, HR hub, recruitment, roster, training and documents.
- Finance: invoices, payments, accounts receivable/collections, GST reconciliation, reporting and invoice disputes.
- SmartERP AI: conversation persistence, multi-provider routes, entitlements, action approvals, evidence/security and model configuration.
- Business support: messaging, notifications, automation rules, executive BI, reporting, exports and SaaS administration.

Several modules include fallback or incomplete implementation paths. Do not count a route, page, migration file, or mocked passing test as proof that a business capability is deployed and working end to end.

## Phase 1 — implemented

1. Owner/admin business-record search through existing global command palette and dashboard search trigger: jobs, quotations, machines, customers, employees and latest invoices. Each category uses authenticated company scope, parameterized and bounded literal matching, a fixed result limit, and reports unavailable sources separately. Exact record navigation is supported where implemented. Search does not expose these records to employees, HR, customer tokens or platform-level super-admin accounts.
2. Owner/admin customer directory with server-side name/email/phone search, deterministic 25-record pagination, exact record links, deleted-record filtering, responsive table and explicit loading/empty/error states.
3. Read-only owner business action center: active unassigned jobs, high-priority active jobs, stock below minimum, issued overdue invoices with open balances (excluding drafts/cancelled and using company date). Returns verified counts and up to three records per category; failures are not shown as zero.
4. Defense in depth: role gates and tenant filters for owner activity/automation reads; tenant-qualified joins in jobs, machine, quotation and dashboard reads; protected search and directory. Direct links are generated from encoded record IDs and search is rate-limited per authenticated account. Local build disables Sentry source map uploads/release creation.
5. Compatible dependency updates: frontend Axios, es-toolkit and minimatch; backend Axios and semver override. Audit after updates: frontend zero reported production advisories, backend two moderate findings in BullMQ/cron-parser; registry's recommended BullMQ 6.9.1 requires a major upgrade from 5.x, so not forced.

## Validation and release gate

- 96 selected backend tests passed across runs, including seven isolated HTTP contract tests and one real SQL fixture test exercising auth/tenant role gates, query parameter validation, literal wildcard matching, per-module failure, directory pagination and action-center data. Mocked contract tests do not prove production PostgreSQL RLS or schema compatibility. An additional disposable PostgreSQL WASM (PGlite) two-tenant fixture test executed the real search, directory and action-center SQL successfully, including deleted/foreign tenant rows, literal wildcards and overdue/current invoice states. No production DB was contacted.
- 112 existing frontend regression tests passed; TypeScript passed. Next.js production build passed with explicit localhost API configuration.
- Docker CLI is present but its daemon was unavailable at review time; the actual SQL was tested in an isolated in-memory PostgreSQL WASM fixture, without loading production migrations or RLS policies. Before merging both codebases, verify the new queries against a non-production database seeded with two distinct tenants, deleted rows, malformed cross-tenant foreign references, and all supported job/invoice states. Confirm RLS policies/app role prevent bypass; test negative access for all portal roles and requests with mismatched company selectors.
- Browser acceptance: sign in using staging owner/admin, verify Ctrl+K and dashboard search trigger, direct navigation, empty/partial/unavailable states, back/close behavior, mobile directory layout and keyboard access; verify other roles cannot retrieve business records. Validate action-center counts against independently queried fixture records, not production financial data.
- Confirm migration history/schema on staging and deployed versions separately; review CI, backup/restore, rollback plan, error monitoring and release approvals before deploying. Frontend and backend should ship together; backend first for backward compatibility.

## Product roadmap — business outcome first

### P0: Reliability and tenant security
- Complete a route-by-role matrix for every GET/mutation, including legacy customer/employee lists, invoices/payroll, document upload/download, notification delivery, work approvals, customer self-service, super-admin features and AI tools.
- Test actual two-tenant database/RLS isolation, account disable/change-role session revocation, Redis/cache tenant keys, CSRF/cookie/CORS boundaries, rate limits for auth and expensive searches, webhook signatures/idempotency, and data redaction. Verify backup and restore on a disposable database.
- Fix remaining BullMQ dependency finding by evaluating v6 migration in a separate branch with worker/repeatable-job/lock/retry compatibility tests; never use audit fix --force in production blindly. Review React 19 and Next proxy migration separately.
- Establish critical e2e CI flows and observability with trace IDs, alerts, safe logs, queue failures and health readiness.

### P1: Revenue workflow and CRM
- Extend the directory into a real CRM with authorized create/edit, duplicate detection, contacts, lead/opportunity stages, follow-up activities, quotations approval and customer history.
- Unify lead/quotation -> customer-approved job -> field proof/completion -> invoice -> payment -> outstanding balance. Avoid duplicate invoices and unsupported status transitions; preserve audit trail.
- Owner dashboard: real revenue/receivables, job profitability, labor/material costs and overdue alerts. Replace placeholder budget figures only once there is a canonical budget/cost model.

### P1: Service operations and procurement
- Improve job assignment by technician skills/availability, SLA escalation, scheduling calendar, recurring service contracts and preventive maintenance.
- Record stock reservations, material consumption by job, purchase approvals, supplier quotations, receipts and low-stock reorder rules. Use actual stock movements rather than editing balances directly.
- Field/mobile UX: quick offline-tolerant work evidence and time logs; clear sync conflict handling; customer updates with permission and delivery verification.

### P2: Finance and HR maturity
- Reconcile customer invoices, collections, refunds and payment records against source ledgers with transaction idempotency, role separation and audit trail. Validate tax and statutory calculations with qualified local professionals before claiming compliance.
- Expense reimbursement and approval, payslip validation, attendance exceptions, leave balances, onboarding and performance history. Enforce least privilege for access to salary and identity documents.
- Reports: tenant-scoped metrics with documented definitions, exports and filters; no fabricated charts or estimates.

### P2: SmartERP AI as a secure business copilot
- Use verified permissions and company context per tool, audit and confirm all material actions, retain conversation context without leaking other tenants, distinguish cited ERP data from model-generated advice.
- Diagnose CNC alarms only from verified model-specific OEM references. If the evidence is missing, say so and escalate to qualified technicians; never fabricate alarm meanings or unsafe maintenance instructions.
- Prioritize actionable questions: what work is overdue, what invoice payment is missing, what stock is needed, which jobs are losing margin, which approvals are waiting. Measure accuracy against fixtures.

### P3: SaaS production operations
- New-tenant onboarding checklist, per-plan configuration, invite and staff roles, safe tenant data export/deletion, usage/cost visibility, clear subscription status and support SLA.
- Measure p95 page/API latency and failed requests under a representative load; profile actual query plans, add tenant-safe indexes only with evidence, and test mobile accessibility.
- Launch with a few service-business pilots, complete onboarding/workflow tests, collect support issues and only then expand modules by actual demand.

Definition of done for each phase: correct persisted real data; role and tenant isolation; unit, integration and browser evidence; loading/error/empty states; production-safe migration/rollback; deployment verification.
