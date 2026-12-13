import { describe, expect, it } from "@effect/vitest";
import { RelayClientPrincipal, RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";

import { accountIds } from "./accountIds.ts";

describe("Self-hosted Clerk migration", () => {
  it("only translates configured users, in both directions", () => {
    const ids = accountIds("user_Live:user_Original,user_Live2:user_Original2");
    expect(ids.relayId("user_Live")).toBe("user_Original");
    expect(ids.clerkId("user_Original2")).toBe("user_Live2");
    expect(ids.relayId("user_Other")).toBe("user_Other");
    expect(ids.clerkId("user_Other")).toBe("user_Other");
    expect(accountIds("").relayId("user_Live")).toBe("user_Live");
  });

  it("rejects malformed, ambiguous or chained mappings", () => {
    for (const input of [
      "a:b",
      "user_A:",
      "user_A:user_A",
      "user_A:user_B,user_A:user_C",
      "user_A:user_B,user_C:user_B",
      "user_A:user_B,user_B:user_C",
    ]) {
      expect(() => accountIds(input)).toThrow(/RELAY_CLERK_ACCOUNT_IDS/);
    }
  });

  it.effect("preserves authenticated tokens, proof keys and access scopes", () =>
    Effect.gen(function* () {
      const ids = accountIds("user_Live:user_Original");
      const principal = {
        userId: "user_Live",
        token: "test-token",
        proofKeyThumbprint: "proof-key",
        dpopScopes: [RelayEnvironmentConnectScope],
      } as const;
      const result = yield* Effect.gen(function* () {
        return yield* RelayClientPrincipal;
      }).pipe(ids.translate, Effect.provideService(RelayClientPrincipal, principal));
      expect(result).toEqual({ ...principal, userId: "user_Original" });
    }),
  );
});
