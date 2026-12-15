import { RelayApi } from "@t3tools/contracts/relay";
import * as Record from "effect/Record";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import { vi } from "vite-plus/test";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { RelayDb } from "./db.ts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpEffect from "effect/http/HttpEffect";
import * as RequestService from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import { dispatchRelay, healthRoutes, isolateHandler } from "./isolateRouter.ts";

it.effect("shares only compilation across concurrent requests and releases each event scope", () =>
  Effect.gen(function* () {
    let builds = 0;
    const released = new Set<string>();
    const handler = yield* isolateHandler(
      Effect.gen(function* () {
        builds++;
        expect(Option.isNone(yield* Effect.serviceOption(RequestService.HttpServerRequest))).toBe(
          true,
        );
        const buildScope = yield* Effect.scope;
        yield* Effect.yieldNow;
        return Effect.gen(function* () {
          const request = yield* RequestService.HttpServerRequest;
          const scope = yield* Effect.scope;
          expect(scope).not.toBe(buildScope);
          const token = request.headers.authorization!;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released.add(token);
            }),
          );
          yield* Effect.yieldNow;
          return { token, scope };
        });
      }),
    );
    const tokens = Array.from({ length: 24 }, (_, i) => "Bearer user-" + i);
    const results = yield* Effect.forEach(
      tokens,
      (authorization) =>
        handler.pipe(
          Effect.provideService(
            RequestService.HttpServerRequest,
            RequestService.fromWeb(
              new Request("https://relay.test/", { headers: { authorization } }),
            ),
          ),
          Effect.scoped,
        ),
      { concurrency: "unbounded" },
    );
    expect(builds).toBe(1);
    expect(results.map((r) => r.token)).toEqual(tokens);
    expect(new Set(results.map((r) => r.scope)).size).toBe(tokens.length);
    expect(released).toEqual(new Set(tokens));
  }),
);

it.effect("retries failed compilation and runs the selected handler on every call", () =>
  Effect.gen(function* () {
    let builds = 0;
    let hits = 0;
    const handler = yield* isolateHandler(
      Effect.suspend(() =>
        ++builds === 1 ? Effect.fail("failed") : Effect.succeed(Effect.sync(() => ++hits)),
      ),
    );
    expect(yield* Effect.flip(handler)).toBe("failed");
    expect(yield* handler).toBe(1);
    expect(yield* handler).toBe(2);
    expect(builds).toBe(2);
  }),
);

it("keeps CORS, hooks and protected paths separate from probes", async () => {
  let checks = 0;
  const protectedRoute = Effect.succeed(Response.empty({ status: 401 }));
  const serve = HttpEffect.toWebHandler(
    dispatchRelay({
      health: Effect.sync(() => Response.text(String(++checks))),
      client: protectedRoute,
      dpopClient: protectedRoute,
      token: protectedRoute,
      server: protectedRoute,
      hostEnrollment: protectedRoute,
      mobile: protectedRoute,
      mobileTelemetry: protectedRoute,
      metadata: protectedRoute,
      hooks: protectedRoute,
      accountWebhooks: protectedRoute,
    }),
  );
  const call = (path: string, method = "GET") =>
    serve(
      new Request("https://relay.test" + path, {
        method,
        headers: { origin: "https://app.test" },
      }),
    );
  const root = await call("/?query=1");
  expect(root.status).toBe(302);
  expect(root.headers.get("location")).toBe("/docs");
  expect(root.headers.has("access-control-allow-origin")).toBe(true);
  expect((await call("/favicon.ico", "HEAD")).status).toBe(404);
  expect(await (await call("/health?x=1")).text()).toBe("1");
  expect(await (await call("/health")).text()).toBe("2");
  for (const path of ["/v1/environments", "/v2/client/devices", "/v1/mobile/agent-activity"]) {
    expect((await call(path)).status).toBe(401);
  }
  expect((await call("/health", "POST")).status).toBe(404);
  expect((await call("/health/private")).status).toBe(404);
  expect((await call("/v1/environments/env/status", "POST")).status).toBe(401);
  const options = await call("/v1/environments", "OPTIONS");
  expect(options.status).toBe(204);
  expect(options.headers.get("access-control-allow-headers")).toContain("dpop");
  const hook = await call("/v1/hooks/key/id/token", "OPTIONS");
  expect(hook.status).toBe(404);
  expect(hook.headers.has("access-control-allow-origin")).toBe(false);
});

it("rechecks Postgres on a warm health route and reports outage and recovery", async () => {
  const scopes = new Set();
  const execute = vi.fn().mockImplementation(() =>
    Effect.gen(function* () {
      scopes.add(yield* Effect.scope);
      if (scopes.size === 2) return yield* Effect.fail("offline");
    }),
  );
  const health = await Effect.runPromise(
    healthRoutes.pipe(
      Layer.provide(
        Layer.effect(
          RelayDb,
          Drizzle.Postgres(Effect.die("unexpected connection")).pipe(
            Effect.map(
              (db) =>
                new Proxy(db, {
                  get: (target, key) => (key === "execute" ? execute : Reflect.get(target, key)),
                }),
            ),
          ),
        ),
      ),
      Layer.provide(HttpServer.layerServices),
      HttpRouter.toHttpEffect,
      isolateHandler,
    ),
  );
  const serve = HttpEffect.toWebHandler(health);
  const check = () => serve(new Request("https://relay.test/health"));
  expect(await (await check()).json()).toEqual({ ok: true, service: "relay" });
  const outage = await check();
  expect(outage.status).toBe(500);
  expect(await outage.json()).toMatchObject({ reason: "database_unavailable" });
  expect((await check()).status).toBe(200);
  expect(execute).toHaveBeenCalledTimes(3);
  expect(scopes.size).toBe(3);
});

it("dispatches every contract method to its declared group", async () => {
  const routes = Record.map(RelayApi.groups, (_, name) => Effect.succeed(Response.text(name)));
  const serve = HttpEffect.toWebHandler(dispatchRelay(routes));
  for (const [name, group] of Object.entries(RelayApi.groups)) {
    for (const endpoint of Object.values(group.endpoints)) {
      const path = endpoint.path.replace(/:\w+/g, "sample");
      const response = await serve(
        new Request("https://relay.test" + path + "?x=1", {
          method: endpoint.method,
        }),
      );
      expect(await response.text(), endpoint.method + " " + path).toBe(name);
    }
  }
});
