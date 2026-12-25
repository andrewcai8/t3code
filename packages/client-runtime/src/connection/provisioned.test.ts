import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DiscoveredProvisionedEnvironment } from "@t3tools/contracts/environmentControl";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BearerConnectionProfile, type ConnectionCatalogEntry, holdsPairing } from "./catalog.ts";
import { BearerConnectionTarget } from "./model.ts";
import {
  isOffDeviceReachablePairingUrl,
  joinProvisionedEnvironment,
  type ProvisionedJoinOutcome,
  provisionedGatewayPairingUrl,
} from "./provisioned.ts";

const environment = Schema.decodeSync(DiscoveredProvisionedEnvironment)({
  requestId: "11111111-1111-4111-a111-111111111111",
  leaseId: "11111111-1111-4111-a111-111111111112",
  sandboxId: "sandbox-1",
  lifecycle: "active",
  environmentId: "remote",
  provider: "namespace",
  label: "proof/repo",
  repository: "proof/repo",
  projectDir: "/private/project",
  threadId: "existing-thread",
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2100-01-01T00:00:00.000Z",
});

function ports(options: {
  readonly pairingUrl: (mint: number) => string;
  readonly canReach: (pairingUrl: string) => boolean;
}) {
  const calls: Array<string> = [];
  let mints = 0;
  return {
    calls,
    ports: {
      isPaired: () => false,
      attach: async () => {
        mints += 1;
        calls.push(`attach:${mints}`);
        return {
          kind: "attached" as const,
          environmentId: environment.environmentId,
          pairingUrl: options.pairingUrl(mints),
        };
      },
      pair: async (pairingUrl: string) => {
        calls.push(`pair:${pairingUrl}`);
        return environment.environmentId;
      },
      canReach: options.canReach,
    },
  };
}

describe("isOffDeviceReachablePairingUrl", () => {
  it("treats a sandbox-hosted pairing URL as reachable off this device", () => {
    expect(isOffDeviceReachablePairingUrl("https://3001-sandbox.e2b.app/pair#token=X")).toBe(true);
  });

  it("treats a loopback pairing URL as not reachable off this device", () => {
    expect(isOffDeviceReachablePairingUrl("http://127.0.0.1:50766/pair#token=X")).toBe(false);
    expect(isOffDeviceReachablePairingUrl("http://localhost:50766/pair#token=X")).toBe(false);
    expect(isOffDeviceReachablePairingUrl("http://[::1]:50766/pair#token=X")).toBe(false);
  });

  it("treats something that is not a URL as not reachable", () => {
    expect(isOffDeviceReachablePairingUrl("not a pairing url")).toBe(false);
  });
});

describe("joinProvisionedEnvironment", () => {
  it("rewrites a loopback pairing URL through the manager gateway", async () => {
    expect(
      provisionedGatewayPairingUrl(
        "https://manager.example/base/",
        environment.leaseId,
        "http://127.0.0.1:50766/pair#token=fresh",
      ),
    ).toBe(
      "https://manager.example/base/api/provisioned-environment/11111111-1111-4111-a111-111111111112/pair#token=fresh",
    );
  });

  it("leaves a provider-hosted pairing URL untouched", () => {
    expect(
      provisionedGatewayPairingUrl(
        "https://manager.example",
        environment.leaseId,
        "https://3001-sandbox.e2b.app/pair#token=fresh",
      ),
    ).toBe("https://3001-sandbox.e2b.app/pair#token=fresh");
  });

  it("pairs with the URL attach just minted when this client can reach it", async () => {
    const { calls, ports: joinPorts } = ports({
      pairingUrl: () => "https://3001-sandbox.e2b.app/pair#token=fresh",
      canReach: isOffDeviceReachablePairingUrl,
    });

    expect(await joinProvisionedEnvironment(environment, joinPorts)).toEqual({ kind: "joined" });
    expect(calls).toEqual(["attach:1", "pair:https://3001-sandbox.e2b.app/pair#token=fresh"]);
  });

  it("reports a loopback pairing URL as unreachable instead of pairing with it", async () => {
    const { calls, ports: joinPorts } = ports({
      pairingUrl: () => "http://127.0.0.1:50766/pair#token=fresh",
      canReach: isOffDeviceReachablePairingUrl,
    });

    expect(await joinProvisionedEnvironment(environment, joinPorts)).toEqual({
      kind: "unreachable",
    });
    expect(calls).toEqual(["attach:1"]);
  });

  it("applies a caller rewrite before reachability and pairing", async () => {
    const { calls, ports: joinPorts } = ports({
      pairingUrl: () => "http://127.0.0.1:50766/pair#token=fresh",
      canReach: isOffDeviceReachablePairingUrl,
    });
    const outcome = await joinProvisionedEnvironment(environment, {
      ...joinPorts,
      rewritePairingUrl: (pairingUrl, lease) =>
        provisionedGatewayPairingUrl("https://manager.example", lease.leaseId, pairingUrl),
    });
    expect(outcome).toEqual({ kind: "joined" });
    expect(calls).toEqual([
      "attach:1",
      "pair:https://manager.example/api/provisioned-environment/11111111-1111-4111-a111-111111111112/pair#token=fresh",
    ]);
  });

  it("mints a fresh pairing URL on every join rather than reusing the last one", async () => {
    const { calls, ports: joinPorts } = ports({
      pairingUrl: (mint) => `https://3001-sandbox.e2b.app/pair#token=${mint}`,
      canReach: () => true,
    });

    await joinProvisionedEnvironment(environment, joinPorts);
    await joinProvisionedEnvironment(environment, joinPorts);

    expect(calls).toEqual([
      "attach:1",
      "pair:https://3001-sandbox.e2b.app/pair#token=1",
      "attach:2",
      "pair:https://3001-sandbox.e2b.app/pair#token=2",
    ]);
  });

  it("pairs a box this device saved only from its host's list, but never one it holds a pairing for", async () => {
    const target = new BearerConnectionTarget({
      environmentId: environment.environmentId,
      label: "proof/repo · Namespace",
      connectionId: `bearer:${environment.environmentId}`,
      box: { managerId: EnvironmentId.make("host") },
    });
    const profile = new BearerConnectionProfile({
      connectionId: target.connectionId,
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl: "https://3001-sandbox.e2b.app",
      wsBaseUrl: "wss://3001-sandbox.e2b.app",
    });
    const outcomes: Array<ProvisionedJoinOutcome> = [];
    const minted: Array<number> = [];
    for (const entry of [
      { target, profile: Option.none(), enabled: true },
      { target, profile: Option.some(profile), enabled: true },
    ] satisfies ReadonlyArray<ConnectionCatalogEntry>) {
      const { calls, ports: joinPorts } = ports({
        pairingUrl: () => "https://3001-sandbox.e2b.app/pair#token=fresh",
        canReach: () => true,
      });
      outcomes.push(
        await joinProvisionedEnvironment(environment, {
          ...joinPorts,
          isPaired: () => holdsPairing(entry),
        }),
      );
      minted.push(calls.filter((call) => call.startsWith("attach")).length);
    }
    expect(outcomes).toEqual([{ kind: "joined" }, { kind: "joined" }]);
    expect(minted).toEqual([1, 0]);
  });

  it("passes a refusal from the manager through with its message", async () => {
    const { calls, ports: joinPorts } = ports({
      pairingUrl: () => "https://3001-sandbox.e2b.app/pair#token=fresh",
      canReach: () => true,
    });

    expect(
      await joinProvisionedEnvironment(environment, {
        ...joinPorts,
        attach: async () => ({ kind: "refused", message: "The lease has expired." }),
      }),
    ).toEqual({ kind: "refused", message: "The lease has expired." });
    expect(calls).toEqual([]);
  });

  it("refuses identity mismatches before and after pairing", async () => {
    const { calls, ports: joinPorts } = ports({
      pairingUrl: () => "https://3001-sandbox.e2b.app/pair#token=fresh",
      canReach: () => true,
    });

    expect(
      await joinProvisionedEnvironment(environment, {
        ...joinPorts,
        attach: async () => ({
          kind: "attached",
          environmentId: EnvironmentId.make("other"),
          pairingUrl: "https://3001-sandbox.e2b.app/pair#token=fresh",
        }),
      }),
    ).toEqual({ kind: "refused", message: "The connection belongs to another environment." });
    expect(calls).toEqual([]);

    expect(
      await joinProvisionedEnvironment(environment, {
        ...joinPorts,
        pair: async () => EnvironmentId.make("other"),
      }),
    ).toEqual({ kind: "refused", message: "The paired server does not match this environment." });
    expect(calls).toEqual(["attach:1"]);
  });
});
