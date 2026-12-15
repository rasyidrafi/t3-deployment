import { RelayApi } from "@t3tools/contracts/relay";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FindMyWay from "effect/http/FindMyWay";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import { layerHealthApi, relayCorsMiddleware, RELAY_HTTP_ROUTER_CONFIG } from "./http/Api.ts";
import { isRelayHookPath } from "./hooks/HookForwarder.ts";

// Called during Worker init, before Alchemy supplies the event context. HttpApiBuilder
// captures its build context. Replace (don't merge) the first caller's context, or
// its credentials, execution context and scoped database pool could escape the event.
// Only compile static routes/services here. All I/O must stay inside the returned effect.
export const isolateValue = <A, E, R2 = never>(build: Effect.Effect<A, E, R2 | Scope.Scope>) =>
  Effect.gen(function* () {
    const init = yield* Effect.context<Exclude<R2, Scope.Scope>>();
    const compiled = yield* Effect.suspend(() =>
      build.pipe(
        Effect.provideService(Layer.CurrentMemoMap, Layer.makeMemoMapUnsafe()),
        Scope.provide(Scope.makeUnsafe()),
      ),
    ).pipe(
      Effect.updateContext((_: Context.Context<never>) => init),
      Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Infinity : 0)),
    );
    // Keep the originating event alive during a shared cold build. Dispatch itself
    // remains interruptible, using the current request's context and scope.
    return Effect.uninterruptible(compiled);
  });

export const isolateHandler = <A, E, R, E2, R2 = never>(
  build: Effect.Effect<Effect.Effect<A, E, R>, E2, R2 | Scope.Scope>,
) => Effect.map(isolateValue(build), Effect.flatten);

export const healthRoutes = HttpApiBuilder.layer(
  HttpApi.make("RelayApi").add(RelayApi.groups.health),
).pipe(Layer.provide(layerHealthApi));

const redirect = relayCorsMiddleware(Effect.succeed(Response.redirect("/docs")));
const notFound = relayCorsMiddleware(Effect.succeed(Response.empty({ status: 404 })));
const preflight = relayCorsMiddleware(Effect.succeed(Response.empty({ status: 204 })));

type Handler<E, R> = Effect.Effect<Response.HttpServerResponse, E, R>;

// Select the smallest router that can serve the request. The public contract
// owns every method and pattern. The selected HttpApiBuilder still authenticates,
// decodes and validates the request and encodes the response.
type Group = keyof typeof RelayApi.groups;
export const dispatchRelay = <E, R>(groups: Record<Group, Handler<E, R>>) => {
  type Route = Handler<E, R | HttpServerRequest.HttpServerRequest>;
  const miss = Effect.succeed(Response.empty({ status: 404 }));
  const index = FindMyWay.make<Route>(RELAY_HTTP_ROUTER_CONFIG);
  index.on("GET", "/", redirect);
  for (const name of Object.keys(RelayApi.groups) as Group[]) {
    for (const endpoint of Object.values(RelayApi.groups[name].endpoints)) {
      index.on(endpoint.method, endpoint.path, groups[name]);
    }
  }

  return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request): Route => {
    const { method, url } = request;
    if (method === "OPTIONS") return isRelayHookPath(url) ? miss : preflight;
    const matched = index.find(method === "HEAD" ? "GET" : method, url);
    return matched?.handler ?? (isRelayHookPath(url) ? miss : notFound);
  });
};
