import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { RelayApi, RelayClientAuth, RelayDpopClientAuth } from "@t3tools/contracts/relay";
import { isNotNull, isNull, or } from "drizzle-orm";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import {
  cloudSpeechLanguages,
  decodeSpeechPcmRequestRaw,
  effectiveSpeechLanguage,
  encodeSpeechWav,
  speechPcm16ToFloat32,
} from "@t3tools/shared/speech";
import { accountIds } from "./accountIds.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayConfiguration from "./Config.ts";
import * as RelayDb from "./db.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as RelayHttpApi from "./http/Api.ts";
import { relayAccountDeletions } from "./persistence/schema.ts";
import * as RelayRuntime from "./runtime.ts";
import * as T3ChatAccounts from "./t3chat/T3ChatAccounts.ts";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing relay origin setting ${name}`);
  return value;
};

const issuer = new URL(required("RELAY_PUBLIC_ORIGIN"));
const proxyKey = Buffer.from(required("RELAY_ORIGIN_KEY"));
if (proxyKey.byteLength !== 64) throw new Error("Invalid relay origin key");

const accounts = accountIds(process.env.RELAY_CLERK_ACCOUNT_IDS ?? "");
const layerDb = Layer.effect(RelayDb.RelayDb, PgDrizzle.makeWithDefaults()).pipe(
  Layer.provide(PgClient.layer({ url: Redacted.make(required("RELAY_DB_URL")) })),
);
const t3ChatSecret = process.env.T3CHAT_LINK_SECRET;
const transcribeUrl = (process.env.TRANSCRIBE_OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "") + "/audio/transcriptions";
const transcribeKey = process.env.TRANSCRIBE_OPENAI_API_KEY;
const transcribeModel = process.env.TRANSCRIBE_OPENAI_MODEL ?? "gpt-transcribe";
const configuration = RelayConfiguration.layer({
  relayIssuer: issuer.origin,
  apns: null,
  apnsDeliveryJobSigningSecret: Redacted.make(required("RELAY_APNS_JOB_SIGNING_SECRET")),
  clerkSecretKey: Redacted.make(required("CLERK_SECRET_KEY")),
  clerkPublishableKey: required("CLERK_PUBLISHABLE_KEY"),
  clerkJwtAudience: required("CLERK_JWT_AUDIENCE"),
  cloudMintPrivateKey: Redacted.make(required("RELAY_MINT_PRIVATE_KEY")),
  cloudMintPublicKey: required("RELAY_MINT_PUBLIC_KEY"),
  managedEndpointBaseDomain: required("RELAY_TUNNEL_ZONE_NAME"),
  managedEndpointNamespace: "prod",
  ...(t3ChatSecret?.trim()
    ? {
        t3Chat: {
          baseUrl: process.env.T3CHAT_URL ?? "https://t3.chat",
          linkSecret: Redacted.make(t3ChatSecret),
        },
      }
    : {}),
});

const api = HttpApi.make("RelayApi")
  .add(RelayApi.groups.health)
  .add(RelayApi.groups.token)
  .add(RelayApi.groups.dpopClient)
  .add(
    HttpApiGroup.make("client")
      .add(RelayApi.groups.client.endpoints.listEnvironments)
      .add(RelayApi.groups.client.endpoints.listHostRequests)
      .add(RelayApi.groups.client.endpoints.listDevices)
      .add(RelayApi.groups.client.endpoints.listDevicesV2)
      .add(RelayApi.groups.client.endpoints.getT3ChatLink)
      .add(RelayApi.groups.client.endpoints.transcribeSpeech)
      .middleware(RelayClientAuth),
  )
  .add(
    HttpApiGroup.make("mobile")
      .add(RelayApi.groups.mobile.endpoints.getAgentActivitySnapshot)
      .middleware(RelayDpopClientAuth),
  );
const client = HttpApiBuilder.group(
  api,
  "client",
  Effect.fnUntraced(function* (handlers) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const store = yield* HostRequests.HostRequestStore;
    const addresses = yield* HostRequests.AccountAddresses;
    const devices = yield* Devices.Devices;
    const chat = yield* T3ChatAccounts.T3ChatAccounts;
    const tunnelLimits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    return handlers
      .handle("listEnvironments", RelayHttpApi.listEnvironmentsHandler(links))
      .handle(
        "listHostRequests",
        RelayHttpApi.listHostRequestsHandler(HostRequests.listHostRequests(store, addresses)),
      )
      .handle("listDevices", RelayHttpApi.listDevicesHandler(devices))
      .handle("listDevicesV2", RelayHttpApi.listDevicesV2Handler(devices))
      .handle("getT3ChatLink", RelayHttpApi.getT3ChatLinkHandler(chat, tunnelLimits))
      .handleRaw("transcribeSpeech", ({ request }) => transcribeSpeech.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)));
  }),
);
const mobile = HttpApiBuilder.group(
  api,
  "mobile",
  Effect.fnUntraced(function* (handlers) {
    const rows = yield* AgentActivityRows.AgentActivityRows;
    const proofs = yield* DpopProofs.DpopProofReplay;
    return handlers.handle(
      "getAgentActivitySnapshot",
      RelayHttpApi.activitySnapshotHandler(MobileRegistrations.getAgentActivitySnapshot(rows), proofs),
    );
  }),
);

const transcribeSpeech = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = new Uint8Array(yield* request.arrayBuffer.pipe(Effect.orDie));
      const decoded = yield* Effect.try(() => decodeSpeechPcmRequestRaw(body)).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!decoded || !transcribeKey)
        return HttpServerResponse.empty({ status: decoded ? 503 : 400 });
      const { audio, encoding, options } = decoded;
      const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
      const form = new FormData();
      form.set("model", transcribeModel);
      if (language !== "auto") form.set("languages[]", language);
      for (const term of [
        ...(options.speechHints ?? []),
        ...options.speechCustomWords.map(({ term }) => term),
      ].slice(0, 100)) {
        if (!/[<>\r\n]/.test(term)) form.append("keywords[]", term);
      }
      form.set(
        "file",
        new Blob(
          [
            encodeSpeechWav(
              encoding === "pcm16"
                ? { s16le: audio }
                : new Float32Array(audio.buffer, audio.byteOffset, audio.byteLength / 4),
            ),
          ],
          { type: "audio/wav" },
        ),
        "dictation.wav",
      );
      const response = yield* Effect.tryPromise(() =>
        fetch(transcribeUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${transcribeKey}` },
          body: form,
          signal: AbortSignal.timeout(120_000),
          redirect: "error",
        }),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (!response?.ok) return HttpServerResponse.empty({ status: 502 });
      const result = (yield* Effect.tryPromise(() => response.json()).pipe(
        Effect.catch(() => Effect.succeed(null)),
      )) as { readonly text?: unknown } | null;
      return HttpServerResponse.jsonUnsafe({
        text: typeof result?.text === "string" ? result.text : "",
      });
    });

// The original Cron Trigger still handles Cloudflare-dependent work. Check for
// pending deletions or notices after finishing the database retention pass.
const cron = HttpRouter.add(
  "POST",
  "/__maintenance",
  Effect.gen(function* () {
    const failures = yield* RelayRuntime.relayCronPruneFailures;
    if (failures.length > 0) {
      yield* Effect.logWarning("Relay origin pruning failed", failures.map((error) => error._tag));
      return HttpServerResponse.empty({ status: 503 });
    }
    const db = yield* RelayDb.RelayDb;
    const pending = yield* db
      .select({ userId: relayAccountDeletions.userId })
      .from(relayAccountDeletions)
      .where(or(isNull(relayAccountDeletions.completedAt), isNotNull(relayAccountDeletions.notifyEmail)))
      .limit(1);
    const needsWorker = pending.length > 0 || process.env.RELAY_EDGE_MAINTENANCE === "true";
    return HttpServerResponse.empty({ status: needsWorker ? 202 : 204 });
  }),
);

const services = Layer.mergeAll(
  AgentActivityRows.layer,
  DeliveryAttempts.layer,
  Devices.layer,
  LiveActivities.layer,
  EnvironmentCredentials.layer,
  EnvironmentLinks.layer,
  HostRequests.layerStore,
  HostRequests.layerAccountAddresses,
  ManagedTunnelLimits.layer.pipe(Layer.provideMerge(T3ChatAccounts.layer)),
  accounts.bearer,
  accounts.dpop,
).pipe(
  Layer.provideMerge(RelayRuntime.layerRelayEnvironmentAccess),
  Layer.provideMerge(accounts.identity),
  Layer.provideMerge(configuration),
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.provideMerge(layerDb),
);
const routes = Layer.merge(
  HttpApiBuilder.layer(api).pipe(
    Layer.provide([
      RelayHttpApi.layerHealthApi,
      RelayHttpApi.layerTokenApi,
      RelayHttpApi.layerDpopClientApi,
      client,
      mobile,
    ]),
    Layer.provide([Etag.layerWeak, RelayRuntime.layerHttpPlatformNotSupported, RelayHttpApi.layerCors]),
    HttpRouter.provideRequest(services),
    Layer.provide(services),
  ),
  cron.pipe(HttpRouter.provideRequest(services)),
).pipe(Layer.provide(NodeServices.layer));
const app = HttpRouter.toWebHandler(routes, {
  disableLogger: true,
  routerConfig: RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG,
  middleware: (handler) =>
    RelayHttpApi.traceRelayHttpRequest(handler).pipe(
      Effect.provide(RelayHttpApi.layerRelayRedaction),
      Effect.withTracerTiming(false),
    ),
});
await app.ready();

const server = createServer(async (incoming, outgoing) => {
  const provided = Buffer.from(incoming.headers["x-t3-relay-origin-key"]?.toString() ?? "");
  if (provided.byteLength !== proxyKey.byteLength || !timingSafeEqual(provided, proxyKey)) {
    outgoing.writeHead(404).end();
    return;
  }

  try {
    // Keep the original encoding when the reverse proxy strips its route prefix.
    const path = incoming.headers["x-t3-relay-origin-path"] ?? incoming.url ?? "/";
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
      outgoing.writeHead(400).end();
      return;
    }
    const headers = new Headers();
    for (const [name, values] of Object.entries(incoming.headersDistinct)) {
      for (const value of values ?? []) headers.append(name, value);
    }
    headers.delete("x-t3-relay-origin-key");
    headers.delete("x-t3-relay-origin-path");
    headers.set("host", issuer.host);
    const method = incoming.method ?? "GET";
    const cancellation = new AbortController();
    outgoing.once("close", () => cancellation.abort());
    const init: RequestInit & { duplex: "half" } = {
      method,
      headers,
      signal: cancellation.signal,
      duplex: "half",
      ...(method === "GET" || method === "HEAD"
        ? {}
        : { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array> }),
    };
    const response = await app.handler(new Request(issuer.origin + path, init));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  }
});
server.listen(8080, "0.0.0.0");
process.once("SIGTERM", () => server.close(() => void app.dispose()));
