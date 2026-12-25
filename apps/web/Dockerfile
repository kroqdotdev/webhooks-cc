# syntax=docker/dockerfile:1
#
# Build from the repository root:
#   docker build -f apps/web/Dockerfile -t webhooks-web .
#
# NEXT_PUBLIC_* values are inlined into the client bundle and the prerendered
# pages at build time, so they are build arguments, not runtime env. Secrets
# are not: pass them to the container at runtime.

FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NEXT_TELEMETRY_DISABLED=1
RUN corepack enable

# The attachment parser (apps/parser-rs), run by the parse worker as a child
# process that sandboxes itself. Built on Debian bookworm, so its glibc is no
# newer than the runner's.
FROM rust:1.100-slim-bookworm AS parser
WORKDIR /parser
# Dependencies first, against stub sources, so that layer survives source changes.
COPY apps/parser-rs/Cargo.toml apps/parser-rs/Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && touch src/lib.rs \
    && cargo build --release --locked --bin webhooks-parser && rm -rf src
COPY apps/parser-rs/src ./src
RUN touch src/main.rs src/lib.rs && cargo build --release --locked --bin webhooks-parser

FROM base AS builder
WORKDIR /app

# Fetch dependencies from the lockfile alone, so this layer survives source
# changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm fetch --frozen-lockfile

COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --offline

ARG NEXT_PUBLIC_APP_URL=https://webhooks.cc
# mailhooks.cc, the second site (lib/site.ts); empty serves webhooks.cc alone.
ARG NEXT_PUBLIC_MAILHOOKS_URL=
ARG NEXT_PUBLIC_WEBHOOK_URL=https://go.webhooks.cc
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_POSTHOG_KEY=
ARG NEXT_PUBLIC_POSTHOG_HOST=
ARG NEXT_PUBLIC_MAINTENANCE_BANNER_ENABLED=
ARG NEXT_PUBLIC_MAINTENANCE_BANNER_TEXT=
ARG NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION=
ARG NEXT_PUBLIC_BING_SITE_VERIFICATION=
# Browser errors to StatOSS (lib/observability-browser.ts); empty sends none.
ARG NEXT_PUBLIC_STATOSS_DSN=
ARG NEXT_PUBLIC_STATOSS_ENVIRONMENT=
# Names the StatOSS release (next.config.ts).
ARG GIT_SHA=

# ARGs reach RUN as environment variables. An empty one is unset rather than
# passed as "", which lib/env.ts would reject as an invalid URL.
# "web..." builds the workspace packages web depends on (the SDK) first. The
# web build script also copies public/ and .next/static into the standalone
# output.
#
# Browser source maps are built when something takes them: PostHog with
# POSTHOG_SOURCEMAPS=1, StatOSS with the statoss_api_key build secret.
# - hog writes a chunk ID into each shipped file. That needs no login as long
#   as it finds no release: with a .git folder or CI variables in here it would
#   ask for one and mark nothing. The files with their maps go to /sourcemaps,
#   which only the "sourcemaps" stage below hands out: the deploy uploads them
#   from its runner, whose identity PostHog trusts, so no PostHog key enters
#   the build.
# - The StatOSS CLI writes its debug ID and uploads from here. It runs second
#   and moves the maps along with the code, so the copies in /sourcemaps
#   describe the files exactly as they are served.
# Then the maps are deleted: they are never served. A step that fails is a
# warning, not a failed build: monitoring must never block a deploy.
ARG POSTHOG_SOURCEMAPS=
RUN --mount=type=secret,id=statoss_api_key \
    for v in $(env | sed -n 's/^\(NEXT_PUBLIC_[A-Z_]*\)=$/\1/p'); do unset "$v"; done; \
    static=.next/standalone/apps/web/.next/static; \
    mkdir -p /sourcemaps; \
    if [ "$POSTHOG_SOURCEMAPS" = 1 ] || [ -s /run/secrets/statoss_api_key ]; then export BROWSER_SOURCEMAPS=1; fi; \
    pnpm --filter "web..." build \
    && cd apps/web \
    && if [ "$POSTHOG_SOURCEMAPS" = 1 ]; then \
         HOG_NO_TELEMETRY=1 pnpm exec hog error-tracking inject "$static" --release-mode symbol-set \
           || echo "WARNING: hog could not mark every file (see above); this release's browser errors in PostHog may show minified stacks"; \
       fi \
    && if [ -s /run/secrets/statoss_api_key ]; then \
         if STATOSS_API_KEY="$(cat /run/secrets/statoss_api_key)" \
              pnpm exec statoss sourcemaps upload "$static" --app webhooks-cc-browser; then \
           echo "StatOSS source maps uploaded"; \
         else \
           echo "WARNING: StatOSS source map upload failed or left files out (see above); this release's browser errors may show minified stacks"; \
         fi; \
       fi \
    && if [ "$POSTHOG_SOURCEMAPS" = 1 ]; then \
         cp -r "$static/." /sourcemaps/ \
           || echo "WARNING: the source maps could not be set aside; this release's browser errors in PostHog may show minified stacks"; \
       fi \
    && find .next/static "$static" -name '*.map' -delete

# The marked files with their maps, for the deploy to upload:
#   docker build --target sourcemaps --output <folder> ...
FROM scratch AS sourcemaps
COPY --from=builder /sourcemaps /

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

COPY --from=builder --chown=node:node /app/apps/web/.next/standalone ./
# lib/docs.ts reads the MDX sources at runtime from ../../content/docs,
# relative to the server's working directory (apps/web).
COPY --from=builder --chown=node:node /app/content ./content
# lib/parsing/parser.ts looks for it here; owned by root so the app cannot replace it.
COPY --from=parser /parser/target/release/webhooks-parser /app/bin/webhooks-parser

ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
