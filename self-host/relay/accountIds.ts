// Environment proofs include the original account ID. Keep that ID stable across a
// Clerk instance change, and always use the current ID when calling Clerk itself.
import {
  RelayClientAuth,
  RelayClientPrincipal,
  RelayDpopClientAuth,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Deletion from "./accounts/AccountDeletion.ts";
import * as Identity from "./auth/IdentityProvider.ts";
import * as Hosts from "./environments/HostRequests.ts";
import * as Api from "./http/Api.ts";
import * as Chat from "./t3chat/T3ChatAccounts.ts";

export function accountIds(pairs: string) {
  const toRelay = new Map<string, string>();
  const toClerk = new Map<string, string>();
  for (const pair of pairs ? pairs.split(",") : []) {
    const [live, original] = pair.split(":");
    if (
      !/^user_[a-zA-Z0-9]+:user_[a-zA-Z0-9]+$/.test(pair) ||
      !live ||
      !original ||
      live === original ||
      [live, original].some((id) => toRelay.has(id) || toClerk.has(id))
    ) {
      throw new Error(
        "RELAY_CLERK_ACCOUNT_IDS must contain disjoint live:original Clerk ID pairs.",
      );
    }
    toRelay.set(live, original);
    toClerk.set(original, live);
  }

  const relayId = (id: string) => toRelay.get(id) ?? id;
  const clerkId = (id: string) => toClerk.get(id) ?? id;
  // Upstream verifies the token and sets the principal before running the handler.
  // Only translate the verified account ID. The token, DPoP key and scopes stay intact.
  const translate = Effect.updateService(RelayClientPrincipal, (principal) => ({
    ...principal,
    userId: relayId(principal.userId),
  }));
  const bearer = Layer.effect(
    RelayClientAuth,
    Effect.map(RelayClientAuth, (auth) =>
      RelayClientAuth.of({
        clientBearer: (handler, options) => auth.clientBearer(translate(handler), options),
      }),
    ),
  );
  const dpop = Layer.effect(
    RelayDpopClientAuth,
    Effect.map(RelayDpopClientAuth, (auth) =>
      RelayDpopClientAuth.of({
        relayDpop: (handler, options) => auth.relayDpop(translate(handler), options),
      }),
    ),
  );

  const directory = Layer.effect(
    Hosts.AccountAddresses,
    Effect.map(Hosts.AccountAddresses, (addresses) =>
      Hosts.AccountAddresses.of({
        verifiedDigests: (id) => addresses.verifiedDigests(clerkId(id)),
      }),
    ),
  );
  const chat = Layer.effect(
    Chat.T3ChatAccounts,
    Effect.map(Chat.T3ChatAccounts, (accounts) =>
      Chat.T3ChatAccounts.of({
        available: accounts.available,
        createLinkUrl: ({ userId }) => accounts.createLinkUrl({ userId: clerkId(userId) }),
        getLink: ({ userId }) => accounts.getLink({ userId: clerkId(userId) }),
        unlink: ({ userId }) => accounts.unlink({ userId: clerkId(userId) }),
      }),
    ),
  );

  return {
    bearer: bearer.pipe(Layer.provide(Api.layerClientAuth)),
    dpop: dpop.pipe(Layer.provide(Api.layerDpopClientAuth)),
    directory: directory.pipe(Layer.provide(Hosts.layerAccountAddresses)),
    chat: chat.pipe(Layer.provide(Chat.layer)),
    deletion: Deletion.layerApi.pipe(
      Layer.updateService(Deletion.AccountDeletion, (accounts) => ({
        ...accounts,
        request: (input) => accounts.request({ ...input, userId: relayId(input.userId) }),
      })),
    ),
    identity: Layer.effect(
      Identity.IdentityProvider,
      Effect.map(Identity.IdentityProvider, (provider) =>
        Identity.IdentityProvider.of({
          verifySessionToken: provider.verifySessionToken,
          verifyOAuthToken: provider.verifyOAuthToken,
          getUserEmails: (userId) => provider.getUserEmails(clerkId(userId)),
        }),
      ),
    ).pipe(Layer.provide(Identity.layerClerk)),
    relayId,
    clerkId,
    translate,
  };
}
