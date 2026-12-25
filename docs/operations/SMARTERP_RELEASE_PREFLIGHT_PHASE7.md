# Phase 7 production release preflight (2026-12-25)

The owner explicitly requested main-branch deployment and acceptance tasks. The isolated browser and PostgreSQL rehearsals of Phase 7 passed. Further production metadata inspection was read-only and found mixed integer/text/UUID identifiers, integer inventory quantities, and a numeric issue ledger. The new compatibility guard validates exact representable stock precision before either a material reservation/settlement or counter invoice can change the physical stock or financial record. The owner material controls reflect the reported precision; whole units only on the current production schema.

Verification before release:
- PostgreSQL synthetic fixture using the observed legacy mixed types (SMARTERP_REHEARSAL_LEGACY_TYPES=1) passed concurrent quote conversion, stock reservation/settlement, closeout, payment, contribution, direct invoice and rollback. Fractional inventory and counter sales on integer stock fail closed before mutation. The original synthetic PostgreSQL fixture and backup/restore also passed.
- 260 selected backend regressions, 118 frontend regressions; 133 frontend routes built including TypeScript.
- Production schema baseline and confirmed 039/040 checksums matched. No untracked 064/065 tables, and aggregate checks found no negative/missing stock or duplicate existing submission IDs. No individual production customer records inspected.
- User-owned local encrypted public-schema recovery archive created before any migration, read/decompression checked and encryption roundtrip verified. The hosted free plan showed no scheduled backups; this is a local logical public-schema backup, not a full hosted snapshot or a restored production clone. No secrets or database records are committed.
- GitHub remote mains matched approved baseline. Render was serving the backend main baseline and configured for automatic deployment. Frontend deployment uses its existing GitHub/Vercel integration.

The actual hosted authentication, other portal workflows, third-party integrations and payment sandbox still require acceptance. Deploy backend only after the controlled additive migrations are verified; verify backend release and health before pushing frontend. Never restore a backup over a live database or undo additive migration history to roll back code.
