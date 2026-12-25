# SmartERP enterprise readiness - Phase 7: isolated browser acceptance

Date: 2026-12-25. Both repositories: smart/enterprise-readiness-phase7.
This builds on Phase 6, not a production release.

## Local rehearsal

The optional browser fixture starts a freshly initialized private PostgreSQL 18 cluster on loopback, synthetic company A/B data, a synthetic login adapter, and canonical authentication/current-membership middleware, RLS, quotation, materials, field proof and actual-cost APIs. Job-detail/customer/profile/login adapters are fixture-only; hosted login providers, infrastructure and all portals are not certified. The frontend is rebuilt with explicit loopback API, synthetic payment configuration and external telemetry/push credentials disabled. The fixture stops after ten minutes or at its temporary stop marker.

From the backend checkout:
```
node scripts/runPhase6Rehearsal.js --disposable
node scripts/runPhase6Rehearsal.js --disposable --browser-fixture
```

The browser command builds the adjacent frontend checkout, verifies available local ports and prints synthetic job IDs and a temporary stop marker. Use only the loopback frontend and fixture-only credentials in the test source. No real tenant data or payments are involved.

## Observed browser results

- Owner A logged in through the fixture adapter and restored its cookie session on reload.
- Recorded INR 50 labour on a job with INR 250.50 materials: INR 300.50 total; reviewed contribution INR 699.50 against INR 1,000 issued subtotal. Verified the independent finance profitability register.
- Reserved 2 units of 4 available; consumed 1 for INR 20, released 1; remaining availability 3, zero open reservations.
- Owner B saw no company A jobs, quotations or finance; navigation directly to company A's job returned Job Not Found.
- Found stale costs after material settlement, unsupported default estimates and duplicated cost display. Fixed dependent cost snapshot invalidation after successful or uncertain material operations, request sequencing, stale review handling, and removed unsupported client/budget/time and cost defaults. Existing issued invoice links to finance view; draft/disputed editing remains available. Signature badge says Recorded, not independently Verified. Inventory alert fetch errors show unavailable; notification dismissal persists for the browser session.
- Fresh built browser retest confirmed automatic update of both panels to INR 20 without manual refresh, zero open reservations and 3 available. Billed job showed View Invoice, paid status, not estimated hours and Recorded acknowledgment. Dismissed notification prompt did not recur during navigation.
- Added additional request generation guard after this browser retest to protect against overlapping refreshes and navigation. Final full tests/build are run separately.

## Verification

- Full frontend suite: 118 passing tests (114 previous + 4 targeted regressions), Next.js compilation/TypeScript and 133 routes passed in the browser fixture.
- Original disposable PostgreSQL 18.6 rehearsal rerun: concurrent quotation conversion, tenant/RLS isolation, stock holds and settlement, closeout proof, invoice/payment, cost-review and aborted transaction safeguards passed.
- Controlled runner inspected and repeated 039, 062-065 without duplicate application. Actual PostgreSQL backup/restore verified 4 controlled migrations, 2 invoices and 2 cost records.
- Both browser fixtures shut down their private database and frontend. No production migration or release.

## Hosted staging remains blocked

A separate test configuration exists, but safety preflight rejects the default postgres database before connecting. Do not bypass it, reuse production credentials or relax RLS. Hosted Supabase, Render and Vercel dashboard sign-in was unavailable. No hosted or production deployment occurred.

Next release gates:
1. Sign in to existing hosting accounts.
2. Verify a dedicated isolated non-production database and role, target identity, verified TLS and baseline prerequisite in the Phase 6 explicit staging preflight.
3. Configure separately scoped staging backend/frontend origins. Do not point staging to production.
4. Apply controlled migrations to the verified staging target and run role-based acceptance, including real authentication, isolation, external integrations, backup/restore.
5. Review and deploy only after explicit release approval. No main branch push or production migration implied by this rehearsal.
