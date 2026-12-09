# Construct-O-Genie (`cog-export`) — Architectural Guardrails

- **Never break COG's existing code structure**:
  1. **One-way dependencies** (enforced by `eslint.config.mjs` `import/no-restricted-paths`):
     - `apps/*` depend only on `packages/*` (and call the Hono API via `@cog/contracts`).
     - `services/*` depend only on `packages/*`. No service imports another service directly.
     - Nothing depends on `apps/*`.
  2. **Shared Packages First**:
     - API schemas, routes, and DTOs go in `packages/contracts`.
     - Reusable UI components/primitives go in `packages/design-system`.
     - Currency/precision math goes in `packages/money`.
  3. **Database & Multi-Tenancy (PostgreSQL + RLS)**:
     - All schema changes must be proper numbered `.sql` migrations with tenant isolation (`org_id` + RLS policies) so `pnpm test:isolation` continues to pass.
  4. **Verify via Monorepo Gates**:
     - Run `pnpm lint`, `pnpm typecheck`, and `pnpm test` after phase changes.
