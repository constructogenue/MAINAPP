# Queue worker — document rendering (Typst), imports, reconciliation.
# CPU-bound work never runs in the request path.

FROM node:22-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /app

# Typst ships as a single static binary — no runtime, no package ecosystem.
# Pin the version: rendering must be reproducible across releases (ADR-0013).
FROM base AS typst
ARG TYPST_VERSION=0.12.0
# The archive's own sha256, checked before it is unpacked (RPT-E-9): a release asset replaced, or a download cut short,
# stops the build instead of shipping a binary nobody verified. Computed from the v0.12.0 asset (twice, 2026-11-24); a
# version bump changes both lines together.
ARG TYPST_SHA256=605130a770ebd59a4a579673079cb913a13e75985231657a71d6239a57539ec3
# ca-certificates is a *recommend* of curl, not a dependency, so
# --no-install-recommends drops it. Without it curl fails TLS against github.com
# with "error setting certificate file", emits nothing, and the empty stream
# reaches `tar -xJ` as "File format not recognized" — and because one failing
# image aborts the whole compose build, NO container is created at all.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /tmp/typst.tar.xz "https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-x86_64-unknown-linux-musl.tar.xz" \
    && echo "${TYPST_SHA256}  /tmp/typst.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/typst.tar.xz --strip-components=1 -C /usr/local/bin typst-x86_64-unknown-linux-musl/typst \
    && rm /tmp/typst.tar.xz

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/ apps/
COPY services/ services/
COPY packages/ packages/
RUN pnpm install --frozen-lockfile --ignore-scripts

FROM deps AS dev
COPY --from=typst /usr/local/bin/typst /usr/local/bin/typst
CMD ["pnpm", "--filter", "@cog/worker", "dev"]

FROM deps AS build
COPY . .
RUN pnpm turbo run build --filter=@cog/worker...
# The worker alone, with its production dependencies (RPT-E-9), as the API's image does: `pnpm deploy` copies @cog/worker
# and the workspace packages it depends on, built, into /deploy. The workspace's dev tree stays behind in this stage.
RUN pnpm --filter=@cog/worker deploy --prod /deploy

FROM node:22-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c AS runtime
ENV NODE_ENV=production
WORKDIR /app
# The render spool the worker and the renderer share is theirs: a volume mounted here empty takes this ownership, so the
# two, both this image and both uid 10001, can write it (a root-owned spool refused the worker's mkdir, EACCES: RPT-E-9).
RUN useradd --system --uid 10001 cog && mkdir -p /renders && chown cog:cog /renders
COPY --from=typst  /usr/local/bin/typst /usr/local/bin/typst
COPY --from=build --chown=cog:cog /deploy ./
USER cog
# Rendering is sandboxed: no network, temp-dir only, templates ship with the
# release and tenant input enters as JSON data (ADR-0013).
# `main.js` is the process; `index.js` is the barrel the API imports, which
# starts nothing, so running it exited at once. `/deploy` is the worker package's own root.
CMD ["node", "dist/main.js"]
