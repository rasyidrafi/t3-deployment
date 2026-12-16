#!/usr/bin/env bash
# No network requests, live credentials, or changes to the deployment checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -r scripts self-host compose.yaml .env.example relay.env.example "$work/"
cd "$work"
unset T3CODE_SOURCE_DIR T3_DEPLOY_LOCK_HELD
reject() {
  if "$@" > output.log 2>&1; then
    echo "Unexpected success: $*" >&2
    exit 1
  fi
}

# A small local origin with two releases, a prerelease and a conflicting main.
git init -q -b main origin
git -C origin config user.name 'Deployment test'
git -C origin config user.email 'test@example.invalid'
mkdir -p origin/infra/relay/src origin/apps/web patches
echo '{"version":"1.0.0"}' > origin/apps/web/package.json
echo original > origin/infra/relay/src/worker.ts
git -C origin add .
git -C origin commit -qm initial
git -C origin tag v1.0.9
git -C origin commit --allow-empty -qm release
git -C origin tag v1.0.10
echo changed > origin/infra/relay/src/worker.ts
git -C origin commit -qam incompatible
git -C origin tag v1.1.0-rc.1
git clone --quiet --no-tags origin t3code

previous=original
for patch in relay unlimited clerk-migration pwa-titlebar voice-transcription openai-voice thread-live voice-calls tailwind-scan live-call-bridge inline-live-timeline live-call-composer live-delegated-turns; do
  cat > "patches/$patch.patch" <<PATCH
--- a/infra/relay/src/worker.ts
+++ b/infra/relay/src/worker.ts
@@ -1 +1 @@
-$previous
+$patch
PATCH
  previous=$patch
done
scripts/sync-upstream v1.0.9
cp .upstream/.t3-source.json before
scripts/sync-upstream --check stable
cmp before .upstream/.t3-source.json
[[ $(git -C t3code describe --tags --exact-match) == v1.0.9 ]]
scripts/sync-upstream
scripts/prepare-upstream
[[ $(git -C t3code describe --tags --exact-match) == v1.0.10 ]]
node -e 'require("node:assert/strict").equal(require("./.upstream/.t3-source.json").version, "1.0.10")'
[[ $(cat .upstream/infra/relay/src/worker.ts) == live-delegated-turns ]]
[[ -z $(git -C t3code status --porcelain) ]]
cp .upstream/.t3-source.json before
reject scripts/sync-upstream main
grep -q 'patch failed' output.log
touch t3code/uncommitted
reject scripts/sync-upstream v1.0.9
grep -q 'uncommitted changes' output.log
rm t3code/uncommitted
cmp before .upstream/.t3-source.json
echo original > origin/infra/relay/src/worker.ts
git -C origin commit -qam compatible
scripts/sync-upstream main
node -e '
  const { version, revision } = require("./.upstream/.t3-source.json");
  require("node:assert/strict").equal(version, "1.0.0-source.g" + revision.slice(0, 12));
'
scripts/sync-upstream stable
rm .upstream/.t3-source.json
reject scripts/sync-upstream v1.0.9
grep -q 'unmarked' output.log
[[ $(git -C t3code describe --tags --exact-match) == v1.0.10 ]]

# Exercise the real Compose interpolation with placeholders and no inherited overrides.
mkdir .relay-state
sed -e 's/^POSTGRES_PASSWORD=$/POSTGRES_PASSWORD=placeholder/' \
  -e 's/^CLERK_PUBLISHABLE_KEY=$/CLERK_PUBLISHABLE_KEY=pk_live_example/' \
  -e 's/^CLERK_CLI_OAUTH_CLIENT_ID=$/CLERK_CLI_OAUTH_CLIENT_ID=example/' .env.example > .env
sed -e 's/^RELAY_HYPERDRIVE_ID=$/RELAY_HYPERDRIVE_ID=example/' \
  -e 's/^CLERK_PUBLISHABLE_KEY=$/CLERK_PUBLISHABLE_KEY=pk_live_example/' \
  -e 's/^CLERK_SECRET_KEY=$/CLERK_SECRET_KEY=sk_live_example/' relay.env.example > relay.env
config=(env -i PATH="$PATH" HOME="$HOME" node scripts/production-config.mjs)
"${config[@]}" --write-client
[[ $(grep -c '^T3CODE_' .relay-state/connect.env) == 5 ]]
if grep -Eq 'SECRET|PASSWORD|sk_live' .relay-state/connect.env; then exit 1; fi
reject env -i PATH="$PATH" HOME="$HOME" CLERK_PUBLISHABLE_KEY=pk_test_example node scripts/production-config.mjs
grep -q 'conflicting' output.log
sed -i 's:sk_live_example:sk_test_example:' relay.env
reject "${config[@]}"
grep -q 'live Clerk keys' output.log
echo "Deployment checks passed."
