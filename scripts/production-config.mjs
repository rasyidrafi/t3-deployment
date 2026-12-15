import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { parseEnv } from "node:util";

function requireSetting(valid, message) {
  if (!valid) throw new Error(message);
}

// Read the effective Compose arguments, including any shell overrides, without logging secrets.
const compose = JSON.parse(execFileSync("docker", ["compose", "config", "--format", "json"]));
const web = compose.services.web.build.args;
const relay = parseEnv(readFileSync("relay.env", "utf8"));
for (const name of Object.keys(relay)) {
  requireSetting(
    process.env[name] === undefined || process.env[name] === relay[name],
    `Unset the conflicting ${name} shell override before deploying.`,
  );
}
requireSetting(
  relay.CLERK_PUBLISHABLE_KEY?.startsWith("pk_live_") &&
    relay.CLERK_SECRET_KEY?.startsWith("sk_live_"),
  "Production requires live Clerk keys in relay.env.",
);
requireSetting(
  web.VITE_CLERK_PUBLISHABLE_KEY === relay.CLERK_PUBLISHABLE_KEY,
  "The web and relay Clerk publishable keys must match.",
);
requireSetting(
  web.VITE_CLERK_CLI_OAUTH_CLIENT_ID && web.VITE_CLERK_JWT_TEMPLATE && relay.CLERK_JWT_AUDIENCE,
  "Set the public CLI OAuth client, JWT template and relay audience.",
);
requireSetting(
  relay.RELAY_HYPERDRIVE_ID && relay.RELAY_API_ZONE_NAME && relay.RELAY_TUNNEL_ZONE_NAME,
  "Set the existing Hyperdrive ID and Cloudflare zones.",
);
const relayHost = relay.RELAY_DOMAIN || `relay.${relay.RELAY_API_ZONE_NAME}`;
requireSetting(
  web.VITE_T3CODE_RELAY_URL === `https://${relayHost}`,
  "Web and Worker relay domains differ.",
);
const hosted = new URL(web.VITE_HOSTED_APP_URL);
requireSetting(
  hosted.protocol === "https:" && hosted.origin === web.VITE_HOSTED_APP_URL,
  "T3_WEB_URL must be the public HTTPS origin without a trailing slash.",
);

const client = {
  T3CODE_HOSTED_APP_URL: hosted.origin,
  T3CODE_RELAY_URL: web.VITE_T3CODE_RELAY_URL,
  T3CODE_CLERK_PUBLISHABLE_KEY: web.VITE_CLERK_PUBLISHABLE_KEY,
  T3CODE_CLERK_JWT_TEMPLATE: web.VITE_CLERK_JWT_TEMPLATE,
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: web.VITE_CLERK_CLI_OAUTH_CLIENT_ID,
};
const clientEnv = Object.entries(client)
  .map(([name, value]) => {
    requireSetting(/^[a-zA-Z0-9._:/+=-]+$/.test(value), `Unexpected characters in ${name}.`);
    return `${name}=${value}\n`;
  })
  .join("");

if (process.argv[2] === "--preflight") {
  // Check the actual instance before running migrations. Live prefixes alone can mix two instances.
  const clerk = async (path) => {
    const response = await fetch(`https://api.clerk.com/v1/${path}`, {
      headers: { Authorization: `Bearer ${relay.CLERK_SECRET_KEY}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    requireSetting(response.ok, `Clerk ${path} check returned HTTP ${response.status}.`);
    const body = await response.json();
    return body.data ?? body;
  };
  const [instance, domains, apps, templates] = await Promise.all(
    ["instance", "domains", "oauth_applications", "jwt_templates"].map(clerk),
  );
  const frontend = Buffer.from(relay.CLERK_PUBLISHABLE_KEY.slice(8), "base64url").toString();
  requireSetting(
    instance.environment_type === "production" &&
      domains.some(
        (domain) =>
          domain.frontend_api_url === `https://${frontend.slice(0, -1)}` && frontend.endsWith("$"),
      ),
    "The Clerk keys must belong to the same production instance.",
  );
  const app = apps.find((item) => item.client_id === client.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID);
  requireSetting(
    app?.public &&
      app.pkce_required &&
      app.device_authorization_grant_enabled &&
      app.redirect_uris.includes("http://127.0.0.1:34338/callback") &&
      ["openid", "profile", "email", "offline_access"].every((scope) =>
        app.scopes.split(" ").includes(scope),
      ),
    "Check the production CLI OAuth client, callback, scopes, PKCE and device grant.",
  );
  requireSetting(
    templates.some(
      (template) =>
        template.name === client.T3CODE_CLERK_JWT_TEMPLATE &&
        [template.claims?.aud].flat().includes(relay.CLERK_JWT_AUDIENCE),
    ),
    "The production JWT template must include the relay audience.",
  );
  console.log("Verified Clerk production instance, CLI OAuth and relay JWT template.");
} else if (process.argv[2] === "--write-client") {
  const path = ".relay-state/connect.env";
  writeFileSync(path + ".new", clientEnv, { mode: 0o600 });
  renameSync(path + ".new", path);
} else if (process.argv[2] === "--smoke") {
  const source = JSON.parse(readFileSync(".upstream/.t3-source.json", "utf8"));
  const get = async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    requireSetting(response.ok, `HTTP ${response.status} at ${url}`);
    return response;
  };
  const version = await (await get(`${hosted.origin}/version.json`)).json();
  requireSetting(
    version.revision === source.revision && version.version === source.version && version.release === source.release,
    "Public web version differs from the prepared revision.",
  );
  // Auth settings are embedded at build time. A rebuild of the same Git commit can still be stale.
  const html = await (await get(`${hosted.origin}/connect`)).text();
  const entry = html.match(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/)?.[1];
  const local = execFileSync("docker", ["compose", "exec", "-T", "web", "cat", "/srv/index.html"], {
    encoding: "utf8",
  });
  requireSetting(entry && local.includes(entry), "The public app has a stale or missing entry script.");
  await get(new URL(entry, hosted));
  const health = await (await get(`${client.T3CODE_RELAY_URL}/health`)).json();
  requireSetting(health.service === "relay" && health.ok, "Relay database check failed.");
  console.log(`Serving T3 Code ${version.release ?? version.version} (${version.revision}) with a healthy relay.`);
}
