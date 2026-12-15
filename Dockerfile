FROM node:26.14.0-bookworm AS build
WORKDIR /src
RUN npm install --global pnpm@12.26.0
ARG VITE_HOSTED_APP_URL
ARG VITE_T3CODE_RELAY_URL
ARG VITE_CLERK_PUBLISHABLE_KEY
ARG VITE_CLERK_JWT_TEMPLATE
ARG VITE_CLERK_CLI_OAUTH_CLIENT_ID
ENV VITE_HOSTED_APP_CHANNEL=latest
ENV NODE_OPTIONS=--max-old-space-size=3072 \
    ROLLDOWN_WORKER_THREADS=2 \
    ROLLDOWN_MAX_BLOCKING_THREADS=2 \
    RAYON_NUM_THREADS=2
# Only persist the web output. BuildKit discards the writable source mount and its node_modules.
RUN --mount=type=bind,source=.upstream,target=/src,rw \
    --mount=type=cache,id=t3-web-pnpm,target=/pnpm/store \
    pnpm --filter '@t3tools/scripts...' --filter '@t3tools/web...' install --store-dir=/pnpm/store --frozen-lockfile --ignore-scripts \
    && APP_VERSION="$(node -p "require('./.t3-source.json').version")" pnpm --filter @t3tools/web build \
    && node scripts/apply-web-brand-assets.ts --channel latest \
    && cp -R apps/web/dist /out \
    && cp .t3-source.json /out/version.json

FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /out/ /srv/
COPY site/ /srv/
