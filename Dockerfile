FROM node:26.14.0-bookworm AS build
WORKDIR /src
RUN npm install --global pnpm@12.26.0
COPY .upstream/ ./
RUN pnpm --filter '@t3tools/scripts...' --filter '@t3tools/web...' install --frozen-lockfile --ignore-scripts
ARG VITE_HOSTED_APP_URL
ARG VITE_T3CODE_RELAY_URL
ARG VITE_CLERK_PUBLISHABLE_KEY
ARG VITE_CLERK_JWT_TEMPLATE
ARG VITE_CLERK_CLI_OAUTH_CLIENT_ID
ENV VITE_HOSTED_APP_CHANNEL=latest
RUN pnpm --filter @t3tools/web build && node scripts/apply-web-brand-assets.ts --channel latest

FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist/ /srv/
