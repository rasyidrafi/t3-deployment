<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-deployment

T3 Code web and the relay’s PostgreSQL database run on this machine with Docker Compose. T3 Connect uses an upstream Cloudflare Worker with Hyperdrive, Clerk for Google sign-in, and Cloudflare Tunnel for managed environments. The `t3code` directory is a Git submodule pinning the exact upstream [pingdotgg/t3code](https://github.com/pingdotgg/t3code) source this deployment builds; the submodule pointer recorded in this repo is the source of truth. [scripts/prepare-upstream](scripts/prepare-upstream) archives the clean submodule `HEAD` into the generated, ignored `.upstream/` directory and applies the patches in [patches/](patches/) there, so the submodule checkout itself is never modified. The relay deploys without Axiom credentials and with Cloudflare Workers Logs disabled. Its mobile telemetry endpoint acknowledges submissions without storing or forwarding them.

## Local setup

Requires Docker Compose, Bash, OpenSSL, Node.js 26.14.0 and pnpm 12.26.0. Node.js and pnpm on the host are used for Worker deployment. Clone recursively so the `t3code` submodule is present (`git clone --recursive https://github.com/rasyidrafi/t3-deployment.git`), or run `git submodule update --init --recursive` in an existing checkout.

```sh
scripts/prepare-upstream
(umask 077; printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" > .env)
docker compose up -d --wait postgres
scripts/migrate-relay
docker compose up -d --build web
```

## Updating the pinned t3code source

The submodule pointer is the t3code version this deployment builds. To move it deliberately:

1. In `t3code/`, fetch and check out the desired commit; keep the submodule clean.
2. Move the existing generated `.upstream/` aside and run `scripts/prepare-upstream` to verify both patches still apply and to regenerate it from the new pin.
3. Run `scripts/migrate-relay`, rebuild and redeploy the web app and, if the relay changed, `scripts/deploy-relay`.
4. Commit the new submodule pointer in this repo (`git add t3code`).

Never edit the submodule in place for a production fix without committing that change in the t3code repo first, then bumping the pointer here. Set `T3CODE_SOURCE_DIR` to prepare `.upstream` from a different t3code checkout instead of the submodule.

Only create `.env` on initial setup. The frontend is available at `http://localhost:5734`. PostgreSQL listens on the Compose network and stores data in the `postgres` volume. Run `scripts/migrate-relay` after updating upstream and before deploying the Worker. The script records applied migration names in PostgreSQL and serializes concurrent invocations.

## Public deployment

1. In Cloudflare, use the `r45.qzz.io` zone. Create a remotely managed tunnel connector on this host. Put its token in a private `tunnel.env` file as `TUNNEL_TOKEN`, then run `docker compose --profile tunnel up -d tunnel`. Route `t3.r45.qzz.io` to `http://web:8080` in that tunnel.
2. Create a database route such as `pg-t3.r45.qzz.io` to `postgres:5432`. Set up the Access service-auth policy and Hyperdrive using Cloudflare’s [private database instructions](https://developers.cloudflare.com/hyperdrive/configuration/connect-to-private-database/). Disable Hyperdrive query caching. Set a password on the restricted database role and enable its login. Use database `relay` and user `relay_runtime` in Hyperdrive.

   ```sh
   docker compose exec postgres psql -X -U relay -d relay
   ```

   ```text
   \password relay_runtime
   ALTER ROLE relay_runtime LOGIN;
   \q
   ```

3. Create a Clerk instance with Google sign-in for the web app and follow the pinned submodule's [T3 Connect setup](t3code/docs/operations/02_connect-setup.md). Create the `t3-relay` JWT template with audience `t3-code-relay`. Create the public CLI OAuth application with PKCE and enable Device Authorization Grant for linking over SSH.
4. Copy `relay.env.example` to a private `relay.env`. Fill in the Hyperdrive configuration ID, Cloudflare credentials and Clerk keys. The deployment token needs permission to create account API tokens so Alchemy can issue a scoped runtime token. Run `scripts/deploy-relay`. Keep the private `.relay-state/` directory on the deployment host across upgrades so Alchemy can reuse its state. The Worker claims `relay.r45.qzz.io` and provisions managed machines under `prod-<digest>.r45.qzz.io`. The example disables Apple push until APNs credentials are supplied. Android push requires the upstream FCM settings.
5. Add the public values from `.env.example` to `.env`, retaining the existing PostgreSQL password, then run `docker compose up -d --build web`. Client values are embedded at build time. Keep Clerk’s secret key and all provider tokens in their private files.
6. On each machine, set `T3CODE_RELAY_URL=https://relay.r45.qzz.io`, `T3CODE_HOSTED_APP_URL=https://t3.r45.qzz.io`, `T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE=t3-relay`, and `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` in the T3 Code process environment. Run `t3 connect link` and confirm the machine appears when signed into the web app with the same Clerk account.

With `RELAY_UNLIMITED_TUNNELS=true`, the relay skips the default per-account cap for accounts without a database override. Cloudflare account limits still apply.
