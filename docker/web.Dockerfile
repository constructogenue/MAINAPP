# apps/web — the internal ERP. The three other surfaces build identically: `APP`
# names the app and `PORT` its port (docker-compose.review.yml passes both).

FROM node:22-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/ apps/
COPY services/ services/
COPY packages/ packages/
RUN pnpm install --frozen-lockfile --ignore-scripts

FROM deps AS dev
CMD ["pnpm", "--filter", "@cog/web", "dev"]

# `next build` with NEXT_OUTPUT=standalone (see the app's next.config.mjs): the
# server and only the files it traces, under `apps/<app>/.next/standalone`.
FROM deps AS build
ARG APP=web
# Baked into the browser bundle here, not read at run time: the address the
# BROWSER reaches the API on. The server side reads API_URL when it runs.
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_OUTPUT=standalone NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL} NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN pnpm turbo run build --filter=@cog/${APP}...

FROM node:22-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c AS runtime
ARG APP=web
ARG PORT=3000
# HOSTNAME: the standalone server binds to it, and in a container it is the
# container's id unless set. PORT: the server ignores package.json's --port.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=${PORT} APP=${APP}
WORKDIR /app
RUN useradd --system --uid 10001 cog
COPY --from=build --chown=cog:cog /app/apps/${APP}/.next/standalone ./
COPY --from=build --chown=cog:cog /app/apps/${APP}/.next/static ./apps/${APP}/.next/static
USER cog
EXPOSE ${PORT}
CMD ["sh", "-c", "exec node apps/${APP}/server.js"]
