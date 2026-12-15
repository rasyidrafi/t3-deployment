<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-deployment

Self-hosted [T3 Code](https://github.com/pingdotgg/t3code) with public Google sign-in and unlimited managed tunnels. The clean `t3code` submodule pins the exact upstream commit. Deployment code, tests and local policy live in this repository.

## Update an existing deployment

Run from the repository root on the deployment host. The default selects the highest stable `vX.Y.Z` tag, excluding prereleases.

```sh
scripts/sync-upstream && scripts/deploy
```

Check the public version and sign in to T3 Connect. Once the release is healthy, record the new pin.

```sh
git add t3code
git commit -m "Update T3 Code to $(git -C t3code describe --tags --always)"
git push
```

| Command | Effect |
| --- | --- |
| `scripts/sync-upstream --check main` | Fetch upstream main and test the patches in a temporary directory. Leave the checkout and generated tree unchanged. |
| `scripts/sync-upstream main` | Switch to upstream main after the patches apply. |
| `scripts/sync-upstream v0.1.16` | Select an exact release. |
| `scripts/prepare-upstream` | Rebuild the ignored `.upstream/` tree from the current submodule HEAD. |
| `scripts/verify` | Run deployment checks, typecheck and test the relay, migrate a disposable database twice, build the candidate web image and validate Caddy. No live credentials required. |
| `scripts/deploy` | Verify the production Clerk instance and CLI settings, run `scripts/verify`, back up state, migrate PostgreSQL, deploy the Worker, switch the web image and check public endpoints. |
| `node scripts/production-config.mjs --smoke` | Compare the live version and commit with the generated tree, then check Connect and relay database health. |

If a patch conflicts, the submodule stays on its prior revision. Fix the affected file in [patches](patches) and rerun the check. To discard a candidate pin before deployment, run `git submodule update --init t3code` and `scripts/prepare-upstream`. The first upgrade from a legacy checkout requires moving the old unmarked `.upstream/` aside once. Keep the private Alchemy state in `.relay-state/`.

## What runs where

| Component | Role |
| --- | --- |
| Caddy in Docker Compose | Serves the production web build at [t3.r45.qzz.io](https://t3.r45.qzz.io) and locally on `127.0.0.1:5734`. [Version metadata](https://t3.r45.qzz.io/version.json) includes the Git revision. |
| PostgreSQL 17 in Docker Compose | Stores relay data in the `postgres` volume. Migrations use an advisory lock and record applied names. |
| Cloudflare Tunnel (`cloudflared`) | Routes public HTTPS to Caddy and carries the private database connection for Hyperdrive. |
| Cloudflare Worker and Hyperdrive | The [relay](https://relay.r45.qzz.io/health) connects to PostgreSQL through Hyperdrive. It provisions separate managed tunnels for linked machines under `prod-<digest>.r45.qzz.io`. |
| Clerk Production and Google OAuth | Authenticate the web app and CLI. Registration is public. The web, relay and clients must agree on the production instance. |

`RELAY_UNLIMITED_TUNNELS=true` skips the default T3 Connect cap. An explicit per-account database override still takes precedence. The relay returns `maxTunnelsOverride: -1` for unlimited accounts, so the web app hides the capacity meter. Cloudflare service quotas still apply.

The build archives the clean submodule and applies [relay infrastructure](patches/relay.patch), [unlimited tunnels](patches/unlimited.patch), [Clerk migration](patches/clerk-migration.patch), [PWA title bar](patches/pwa-titlebar.patch), [Live server](patches/live-voice-server.patch) and [Live web](patches/live-voice-web.patch) in that order. [self-host](self-host) supplies the Alchemy entry point and identity adapter. The stack keeps the existing Hyperdrive and Alchemy resource names, places the Worker in `aws:ap-south-1` and requires neither PlanetScale nor Axiom. Workers Logs are disabled. The mobile telemetry route returns 204 without forwarding or storing submissions. Public OAuth information pages are under [site](site).

### Relay CPU and request isolation

The [relay router](self-host/relay/isolateRouter.ts) indexes methods and paths from the pinned API contract. Each Worker isolate compiles a route group on first use. Protected groups share a lazy service graph. Health, OAuth discovery and mobile telemetry load independently. The root redirect, unmatched paths and ordinary CORS preflights skip group compilation. Failed builds can retry.

Both verification and deployment run [build-relay-docs](scripts/build-relay-docs) after installing dependencies. It renders Scalar and the OpenAPI spec locally. Cloudflare Static Assets serves `/docs` and `/openapi.json` before the Worker. Keep `.upstream/infra/relay/relay-public` limited to these two generated files and their header rules. The asset responses have no Worker-generated trace header.

Keep request I/O inside handlers when updating the upstream pin. The shared router can hold Alchemy's lazy Drizzle proxy because it resolves the pool from the current event scope. Never capture a live connection, request, principal or execution context during router construction. The [isolation tests](self-host/relay/isolateRouter.test.ts) cover concurrent calls and database failure and recovery.

After a rollout, compare equal traffic windows in Cloudflare Workers Analytics. Filter to the relay and `fetch` events. Compare CPU p50 and p95 for successful requests and divide `exceededResources` by all fetches. Include cold starts in the comparison. Local routing benchmarks exclude Cloudflare startup, network calls and database work.

## Set up a new host

Use Linux with Bash, Git, GNU coreutils, flock, OpenSSL, Docker Compose, Node.js 26.14.0 and pnpm 12.26.0. Initialize the submodule, then create the private configuration files **only on a fresh install**. Keep existing database passwords on upgrades.

```sh
git submodule update --init --recursive
umask 077
sed "s/^POSTGRES_PASSWORD=$/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env.example > .env
cp relay.env.example relay.env
scripts/prepare-upstream
docker compose up -d --wait postgres
scripts/migrate-relay
docker compose exec postgres psql -X -U relay -d relay
```

In psql, set a separate password for the runtime role and enable login.

```text
\password relay_runtime
ALTER ROLE relay_runtime LOGIN;
\q
```

1. Put the Cloudflare Tunnel connector token in `tunnel.env` as `TUNNEL_TOKEN`. Run `docker compose --profile tunnel up -d tunnel`. Route the public app hostname to `http://web:8080` and the private database hostname to `postgres:5432`.
2. Set up [Hyperdrive over Cloudflare Access](https://developers.cloudflare.com/hyperdrive/configuration/connect-to-private-database/) with a service-auth policy, database `relay`, user `relay_runtime` and query caching off. Set the Hyperdrive ID, zones and Cloudflare credentials in `relay.env`. Alchemy needs token creation permission for the scoped runtime token.
3. Configure a **production** Clerk instance with verified DNS and certificates. Enable public sign-ups and Google sign-in with your published Google OAuth app. Review [the public pages](site) for your deployment and use `/about`, `/privacy` and `/terms` for branding. You can serve them before enabling login with `docker compose up -d --build web`.
4. Follow [upstream Connect setup](t3code/docs/operations/02_connect-setup.md). Use the `t3-relay` JWT template with audience `t3-code-relay`. Create a public CLI OAuth client with PKCE, device grant, callback `http://127.0.0.1:34338/callback` and scopes `openid profile email offline_access`.
5. Set the same live publishable key in `.env` and `relay.env`. Put the CLI client ID in `.env` and the Clerk secret **only** in `relay.env`. APNs and FCM are optional. Run `scripts/deploy`.

The generated `.relay-state/connect.env` contains only public client settings. Export these in each T3 Code process environment, including its service launcher. For a new headless machine, run `t3 connect login --headless`, then `t3 connect link` and `t3 connect status`.

On Linux machines managed by [my-opencode](https://github.com/rasyidrafi/my-opencode), apply the dotfiles and run `mise run t3code:setup` and `mise run t3code:connect`. These tasks follow the stable release served at `/version.json`. Only exact upstream release tags publish a plain `X.Y.Z` version. An untagged checkout carries a `-source.g<commit>` suffix so clients cannot mistake its package manifest for a stable release. Deploying the web app does not restart linked machines.

### Switching Clerk instances

Leave `RELAY_CLERK_ACCOUNT_IDS` blank on a new install. Machine proofs contain the original account ID. To retain existing links after changing Clerk instances, verify ownership in both instances, including the stable Google provider subject and verified primary email. Never infer a match from email alone. Set the private mapping in `relay.env` as `user_Live:user_Original`, with commas between disjoint pairs. Keep the mapping across upgrades while the original links are in use.

The relay translates the verified production identity for existing records and uses the live ID for Clerk lookups. Other users keep their normal IDs. Clients should sign in again with the production instance. Check the T3 Connect account list before relinking any machine.

## Recovery

Each deploy saves a PostgreSQL dump, any existing Alchemy stack state and the previous web version under `.relay-state/backups/`. Back up `.env`, `relay.env`, `tunnel.env` and `.relay-state/` privately off-host. Keep them out of Git. Preserve the production Worker signing keys when restoring state.

For a web-only rollback to the previous image, run the following commands before another deploy replaces the rollback tag.

```sh
docker image tag t3-deployment-web:rollback t3-deployment-web:latest
docker compose up -d --no-deps --no-build web
```

For a relay rollback, review database compatibility, select the previous pin and deploy the compatible Worker. Check `scripts/deploy-relay --dry-run --no-input` after preparing that pin. A web rollback leaves the Worker and database unchanged. Restore a database dump in isolation first, account for newer writes and follow [upstream account deletion recovery](t3code/docs/operations/02_connect-setup.md#account-deletion-webhook) before replacing live data.

## Live voice on a linked machine

The web client and the linked T3 server both need the Live patches. On the linked machine, run `scripts/prepare-upstream` from this checkout, then in `.upstream` run `pnpm install --frozen-lockfile` and `pnpm --filter t3 run build:bundle`. Start `node apps/server/dist/bin.mjs` with the same connection arguments as the machine's existing T3 server. An unmodified upstream CLI lacks the Live RPCs.

Set `RAWROUTE_BASE_URL` (HTTPS URL ending in `/v1`) and `RAWROUTE_API_KEY` in the linked server's private environment. Use a key in the intended RawRoute workspace with an enabled Codex OAuth account and no spend cap. Never put the key in Vite variables or the web image.

Open a saved thread in the patched web client over HTTPS or localhost. Use **Live settings** beside the phone button. Settings stay on this device. No window ID or action approval is saved.

| Mode | What happens |
|---|---|
| Live | Talk to GPT Live. Coding requests enter the selected thread’s normal queue, with its existing provider and permissions. Ending the call stops audio and feedback. Submitted tasks remain in the thread. |
| Skydive (experimental) | Share a screen over H.264 WebRTC, speak or type an instruction, and optionally show ink on the preview. Display capture uses this browser’s screen and is view-only. |
| Live and Skydive | Start with Live. Use the monitor and phone buttons to switch. The previous peer closes and its control socket must acknowledge closure before the next peer starts. A switch can pass up to 2,000 characters of the latest caption as context. There is a brief interruption. |

Each call uses one media peer and one server control socket to RawRoute. The existing T3 connection carries RPCs. The microphone can be disabled before connecting and enabled during a call. Screen capture requires browser permission. The Skydive protocol adapter is derived from the RawRoute Rosetta fork at `a81a4c2` (`src/realtime/skydive.ts`).

### Optional computer window

To make windows available on a trusted linked host, install CUA Driver on the server PATH, start its daemon in the desktop session and set `T3_LIVE_COMPUTER=1` for the T3 server. This grants clients with both environment maintenance and orchestration operate permissions access to the window list and, during Skydive, window captures and targeted input. Leave it unset on hosts where those clients should not have desktop access.

Select **Window**, press **Refresh** and choose the window before starting. The client requests at most one snapshot per second over the existing T3 connection, then encodes those frames into the same Skydive video track. Check the marked point before choosing **Allow once** or **Deny**. Only single and double clicks are supported. The driver rechecks the window identity and image size, but content can still change before a click. Check the result before retrying an unverified action. End the call to release capture.
