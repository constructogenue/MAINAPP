# Construct-O-Genie

Multi-tenant B2B SaaS ERP for commercial interior design-build contractors in
India. A rebuild of a working single-tenant application ("Luxeworx Atelier"),
which becomes tenant #1.

## Start here

[`docs/TOPOLOGY.md`](./docs/TOPOLOGY.md) — the system, its boundaries, the stack,
and the defects carried in from the legacy app. Then
[`docs/adr/`](./docs/adr/), then
[`docs/OPEN-DECISIONS.md`](./docs/OPEN-DECISIONS.md).

## Layout

```
apps/          web · admin · vendor-portal · client-portal
services/      identity · tenancy · projects · procurement
               finance · siteops · workflow
packages/      contracts · design-system · service-kit
docs/          TOPOLOGY.md · adr/ · OPEN-DECISIONS.md · ENTERPRISE-READINESS.md
```

Two sibling repositories live beside this one in the workspace and are
deliberately not part of it: `tally-connector` (installed on a customer's
machine, released on their schedule) and `infrastructure` (separate credentials
and access list).

## The rule

**Dependencies point one way.** Apps depend on packages. Services depend on
packages. No service imports another service — they go through
`packages/contracts`. Nothing depends on an app.

This is enforced by `import/no-restricted-paths` in
[`eslint.config.mjs`](./eslint.config.mjs), so CI fails in seconds rather than
the boundary eroding quietly.

## Running it: two modes

The stack runs in containers (ADR-0015), in one of two modes. Both use the same
database, seed and ports: the staff app on 3000, admin on 3001, the vendor
portal on 3002, the client portal on 3003 and the API on 4000.

| Mode | Command | What runs | Use it for |
|---|---|---|---|
| **Dev** | `docker compose up -d` | the four apps under `next dev`, the API under `tsx watch`, the source mounted in | writing code |
| **Review** | `pnpm review` | the four apps from their production image (`next build`, then Next's standalone server), the API from its runtime image, nothing mounted | reviewing, demos, and the gate's browser step |

`pnpm review` builds the five images one at a time, starts them and seeds. A
source change reaches review mode only by running it again. `docker compose up
-d` switches back to dev.

Measured on the same machine, database and seed (2026-09-27), five staff pages,
first visit after a cold start: dev took 2.8–32 s to load a page, review
0.2–1.3 s; web held 1.1 GiB on dev and 0.14 GiB on review. The numbers are in
`CLAUDE.md`.

Review mode is still this machine with synthetic data. It keeps the local
sign-in (an email as the credential), so it is not a deployment.

## Commands

```bash
pnpm install
pnpm review           # review mode: production builds, seeded
pnpm dev              # everything, in parallel, on the host
pnpm build            # affected only, in dependency order
pnpm test
pnpm test:isolation   # proves tenant A cannot read tenant B
pnpm verify           # the gate; its browser step runs on review mode
```

## Never

Nothing in `../_private/` enters this repository. It holds a live customer
database, a signed client contract and secrets. Test fixtures are synthetic.
See [ADR-0007](./docs/adr/0007-client-data-excluded-from-version-control.md).
