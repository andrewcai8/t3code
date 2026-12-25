import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentProvisionInput } from "@t3tools/contracts/environmentControl";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  GuestNotServing,
  makeProvisionControl,
  type ProvisionControlPorts,
} from "./ProvisionControl.ts";
import { ProvisionOperationStore } from "./ProvisionOperationStore.ts";
import { ProvisionPreparationManifest } from "./ProvisionPreparation.ts";
import { createProvisionedLeaseRegistry } from "./ProvisionedLeaseRegistry.ts";
import { Provisioning, ProvisionProviderPorts } from "./Provisioning.ts";
import type { ProvisionRuntimeArtifact } from "./config.ts";
import { E2bPlacementUnavailable } from "./e2bResume.ts";
const decodeInput = Schema.decodeUnknownSync(EnvironmentProvisionInput);
const input = decodeInput({
  requestId: "56d8ba31-df41-4918-be6a-acab453c8aed",
  provider: "e2b",
  providerInstanceId: "codex",
});
const manifest = Schema.decodeUnknownSync(ProvisionPreparationManifest)({
  input,
  request: {
    ...input,
    sourceRevision: null,
    templateId: "template",
    strategy: "direct",
    preparationHash: "a".repeat(64),
  },
  preparation: {
    requestId: input.requestId,
    root: "/private/operation",
    repository: null,
    artifact: {
      archivePath: "/private/archive",
      sha256: "b".repeat(64),
      revision: "c".repeat(40),
      entrypoint: "dist/bin.mjs",
    },
    runtimeExecutable: "node",
    port: 3773,
    readinessTimeoutSeconds: 180,
    brokerTtl: "7d",
    files: [],
  },
  localArtifact: {
    path: "/private/archive",
    sha256: "b".repeat(64),
    revision: "c".repeat(40),
    entrypoint: "dist/bin.mjs",
    runtimeExecutable: "node",
  },
  egressAllow: [],
});
/** Ports the upgrade path owns, for cases that never upgrade. */
const noRuntimePorts = {
  pinnedRuntime: async () => null,
  setRuntime: async () => {
    throw new Error("Unexpected setRuntime");
  },
  prepare: () => Effect.die("Unexpected prepare"),
  deliverFirstTurn: async () => {
    throw new Error("Unexpected first turn");
  },
  readFirstTurn: async () => null,
  forgetFirstTurn: async () => {},
  listFirstTurns: async () => [],
} satisfies Pick<
  ProvisionControlPorts,
  | "pinnedRuntime"
  | "setRuntime"
  | "prepare"
  | "deliverFirstTurn"
  | "readFirstTurn"
  | "forgetFirstTurn"
  | "listFirstTurns"
>;

it.effect(
  "ready survives a lost lease receipt, attachment uses fresh grants, and heartbeat extends compute before the lease",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const actual = createProvisionedLeaseRegistry(sql);
      const calls: string[] = [];
      let loseLeaseReply = true;
      let rejectTouch = false;
      let grants = 0;
      const ports: ProvisionProviderPorts["Service"] = {
        create: () =>
          Effect.sync(() => {
            calls.push("create");
            return { provider: "e2b" as const, sandboxId: "sandbox" };
          }),
        recoverCreate: () => Effect.succeed([]),
        fork: () => Effect.die("unexpected fork"),
        recoverFork: () => Effect.succeed([]),
        dispose: () => Effect.void,
        prepare: () =>
          Effect.sync(() => {
            calls.push("prepare");
            return {
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: "c".repeat(40),
              artifactSha256: "b".repeat(64),
            };
          }),
      };
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, ports),
      );
      const leases = {
        ...actual,
        register: async (...args: Parameters<typeof actual.register>) => {
          const result = await actual.register(...args);
          if (loseLeaseReply) {
            loseLeaseReply = false;
            throw new Error("lost durable lease reply");
          }
          return result;
        },
        touch: async (...args: Parameters<typeof actual.touch>) => {
          calls.push("touch-lease");
          return actual.touch(...args);
        },
      };
      const make = () =>
        makeProvisionControl(
          store,
          provisioning,
          {
            ...noRuntimePorts,
            freeze: async () => manifest,
            load: async () => manifest,
            attach: async () => ({
              pairingUrl: `https://remote/pair#token=grant-${++grants}`,
              remoteAccess: { origin: "https://remote", brokerToken: "private-broker" },
            }),
            touch: async () => {
              calls.push("touch-provider");
              if (rejectTouch) throw new Error("provider unavailable");
              return "running" as const;
            },
          },
          leases,
        );
      expect((yield* make().provision(input).pipe(Effect.result))._tag).toBe("Failure");
      const ready = yield* make().provision(input);
      expect(ready).toMatchObject({
        kind: "ready",
        requestId: input.requestId,
        environment: {
          environmentId: "remote",
          leaseId: input.requestId,
          sandboxId: "sandbox",
          control: { brokerCredentialPath: "/private/operation/broker-token" },
        },
      });
      expect(calls).toEqual(["create", "prepare"]);
      expect(yield* make().attach({ requestId: input.requestId })).toEqual({
        kind: "attached",
        environmentId: "remote",
        pairingUrl: "https://remote/pair#token=grant-1",
      });
      expect(yield* make().attach({ requestId: input.requestId })).toEqual({
        kind: "attached",
        environmentId: "remote",
        pairingUrl: "https://remote/pair#token=grant-2",
      });
      // A client names the owner; only the environment the box reported may own its lease.
      expect(
        yield* make().claim({
          leaseId: input.requestId,
          environmentId: EnvironmentId.make("andrew-megpt-host"),
          threadId: "thread",
        }),
      ).toMatchObject({ kind: "refused", reason: "unknown" });
      expect((yield* Effect.promise(() => actual.findById(input.requestId)))?.owner).toBeNull();
      expect(
        yield* make().claim({
          leaseId: input.requestId,
          environmentId: EnvironmentId.make("remote"),
          threadId: "thread",
        }),
      ).toEqual({ kind: "claimed" });
      expect(yield* make().touch({ leaseId: input.requestId })).toEqual({ kind: "touched" });
      expect(calls.slice(-2)).toEqual(["touch-provider", "touch-lease"]);
      rejectTouch = true;
      expect((yield* make().touch({ leaseId: input.requestId }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(calls.slice(-2)).toEqual(["touch-lease", "touch-provider"]);
      yield* Effect.promise(() => actual.markDisposed(input.requestId));
      expect(yield* make().provision(input)).toMatchObject({ kind: "refused", reason: "disposed" });
      expect(yield* make().attach({ requestId: input.requestId })).toMatchObject({
        kind: "refused",
      });
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("a request the host ended on its own tells the caller why", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProvisionOperationStore;
    const reason = "Setup made no progress for 45 minutes, so its machine was disposed.";
    yield* store.advance(yield* store.accept(manifest.request), { kind: "disposed", reason });
    const provisioning = yield* Provisioning.make.pipe(
      Effect.provideService(ProvisionProviderPorts, {
        create: () => Effect.die("Unexpected create"),
        recoverCreate: () => Effect.succeed([]),
        fork: () => Effect.die("Unexpected fork"),
        recoverFork: () => Effect.succeed([]),
        dispose: () => Effect.void,
        prepare: () => Effect.die("Unexpected prepare"),
      }),
    );
    const control = makeProvisionControl(
      store,
      provisioning,
      {
        ...noRuntimePorts,
        freeze: async () => manifest,
        load: async () => manifest,
        attach: async () => {
          throw new Error("Unexpected attach");
        },
        touch: async () => "running" as const,
      },
      createProvisionedLeaseRegistry(sql),
    );
    expect(yield* control.provision(input)).toEqual({
      kind: "refused",
      reason: "disposed",
      message: reason,
    });
  }).pipe(
    Effect.provide(
      ProvisionOperationStore.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

const namespaceInput = Schema.decodeSync(EnvironmentProvisionInput)({
  requestId: "9c1f2d6e-7d0a-4a7f-9d4e-2b1c3a5e7f90",
  provider: "namespace",
  providerInstanceId: "codex",
});
const namespaceManifest = Schema.decodeUnknownSync(ProvisionPreparationManifest)({
  ...manifest,
  input: namespaceInput,
  request: {
    ...namespaceInput,
    companionInstanceIds: ["claude_work", "cursor_home"],
    sourceRevision: null,
    preparationHash: "a".repeat(64),
    creator: "user",
    tenantId: "tenant",
    size: "m",
    image: "tahoe",
    region: "iad",
    idleTimeoutMinutes: 30,
  },
  preparation: { ...manifest.preparation, requestId: namespaceInput.requestId },
});

it.effect(
  "records the loopback origin a Namespace attach published and hands it to the next attach",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      const resource = {
        provider: "namespace" as const,
        devboxId: "box",
        devboxName: `t3-${namespaceInput.requestId}`,
        instanceId: "instance",
        region: "iad",
        workspaceDir: "/Users/runner/workspaces",
      };
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, {
          create: () => Effect.succeed(resource),
          recoverCreate: () => Effect.succeed([]),
          fork: () => Effect.die("unexpected fork"),
          recoverFork: () => Effect.succeed([]),
          dispose: () => Effect.void,
          prepare: () =>
            Effect.succeed({
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: "c".repeat(40),
              artifactSha256: "b".repeat(64),
            }),
        }),
      );
      const received: Array<unknown> = [];
      let grants = 0;
      const namespaceProxy = { proxyId: "provision-box", proxyOrigin: "http://127.0.0.1:50766" };
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => namespaceManifest,
          load: async () => namespaceManifest,
          attach: async (_operation, _manifest, recordedProxy) => {
            received.push(recordedProxy);
            return {
              pairingUrl: `${namespaceProxy.proxyOrigin}/pair#token=grant`,
              namespaceProxy,
              remoteAccess: {
                origin: namespaceProxy.proxyOrigin,
                brokerToken: `broker-${++grants}`,
              },
            };
          },
          touch: async () => "running" as const,
        },
        leases,
      );
      expect(yield* control.provision(namespaceInput)).toMatchObject({ kind: "ready" });
      expect(yield* control.attach({ requestId: namespaceInput.requestId })).toEqual({
        kind: "attached",
        environmentId: "remote",
        pairingUrl: "http://127.0.0.1:50766/pair#token=grant",
      });
      expect(yield* Effect.promise(() => leases.findById(namespaceInput.requestId))).toMatchObject({
        state: "active",
        providerInstanceId: "codex",
        companionInstanceIds: ["claude_work", "cursor_home"],
        namespaceProxy,
        remoteAccess: { origin: "http://127.0.0.1:50766", brokerToken: "broker-1" },
      });
      yield* control.attach({ requestId: namespaceInput.requestId });
      expect(received).toEqual([undefined, namespaceProxy]);
      expect(yield* Effect.promise(() => leases.findById(namespaceInput.requestId))).toMatchObject({
        remoteAccess: { origin: "http://127.0.0.1:50766", brokerToken: "broker-2" },
      });
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "asks the caller to wake a box that is not serving, and fails any other attach error",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      let attachError: Error = new GuestNotServing();
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, {
          create: () => Effect.succeed({ provider: "e2b" as const, sandboxId: "sandbox" }),
          recoverCreate: () => Effect.succeed([]),
          fork: () => Effect.die("unexpected fork"),
          recoverFork: () => Effect.succeed([]),
          dispose: () => Effect.void,
          prepare: () =>
            Effect.succeed({
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: "c".repeat(40),
              artifactSha256: "b".repeat(64),
            }),
        }),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => manifest,
          load: async () => manifest,
          attach: async () => {
            throw attachError;
          },
          touch: async () => "running" as const,
        },
        leases,
      );
      expect(yield* control.provision(input)).toMatchObject({ kind: "ready" });
      const notServing = {
        kind: "refused",
        reason: "not-serving",
        message: "This chat's cloud machine is not serving. Wake it first.",
      };
      expect(yield* control.attach({ requestId: input.requestId })).toEqual(notServing);
      attachError = new E2bPlacementUnavailable({
        message: "E2B could not place sandbox sandbox",
        failure: "provider-unavailable",
      });
      expect(yield* control.attach({ requestId: input.requestId })).toEqual(notServing);

      attachError = new Error("pairing endpoint answered 500");
      const failure = yield* Effect.flip(control.attach({ requestId: input.requestId }));
      expect([failure._tag, failure.message]).toEqual([
        "EnvironmentControlError",
        "Cloud provisioning could not be reconciled. Retry the same request.",
      ]);

      yield* Effect.promise(() => leases.markPaused(input.requestId));
      expect(yield* control.attach({ requestId: input.requestId })).toEqual(notServing);
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "a heartbeat the provider answers with a gone box refuses as missing and marks the lease",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      let provider: "running" | "missing" = "running";
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, {
          create: () => Effect.succeed({ provider: "e2b" as const, sandboxId: "sandbox" }),
          recoverCreate: () => Effect.succeed([]),
          fork: () => Effect.die("unexpected fork"),
          recoverFork: () => Effect.succeed([]),
          dispose: () => Effect.void,
          prepare: () =>
            Effect.succeed({
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: "c".repeat(40),
              artifactSha256: "b".repeat(64),
            }),
        }),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => manifest,
          load: async () => manifest,
          attach: async () => ({
            pairingUrl: "https://remote/pair#token=grant",
            remoteAccess: { origin: "https://remote", brokerToken: "private-broker" },
          }),
          touch: async () => provider,
        },
        leases,
      );
      expect(yield* control.provision(input)).toMatchObject({ kind: "ready" });
      yield* Effect.promise(() =>
        leases.claim({
          leaseId: input.requestId,
          owner: { environmentId: "remote", threadId: "thread" },
        }),
      );
      expect(yield* control.touch({ leaseId: input.requestId })).toEqual({ kind: "touched" });
      provider = "missing";
      const missing = {
        kind: "refused",
        reason: "missing",
        message: "The provider no longer has this workspace. It cannot be reconnected.",
      };
      expect(yield* control.touch({ leaseId: input.requestId })).toEqual(missing);
      expect(yield* Effect.promise(() => leases.findById(input.requestId))).toMatchObject({
        state: "missing",
      });
      expect(yield* control.touch({ leaseId: input.requestId })).toEqual(missing);
      expect(yield* control.attach({ requestId: input.requestId })).toMatchObject({
        kind: "refused",
      });
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "only a client heartbeat ends a run of unwatched Mac moves; the host renewing a box it woke does not",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, {
          create: () => Effect.succeed({ provider: "e2b" as const, sandboxId: "sandbox" }),
          recoverCreate: () => Effect.succeed([]),
          fork: () => Effect.die("unexpected fork"),
          recoverFork: () => Effect.succeed([]),
          dispose: () => Effect.void,
          prepare: () =>
            Effect.succeed({
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: "c".repeat(40),
              artifactSha256: "b".repeat(64),
            }),
        }),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => manifest,
          load: async () => manifest,
          attach: async () => ({
            pairingUrl: "https://remote/pair#token=grant",
            remoteAccess: { origin: "https://remote", brokerToken: "private-broker" },
          }),
          touch: async () => "running" as const,
        },
        leases,
      );
      expect(yield* control.provision(input)).toMatchObject({ kind: "ready" });
      yield* Effect.promise(() =>
        leases.claim({
          leaseId: input.requestId,
          owner: { environmentId: "remote", threadId: "thread" },
        }),
      );
      yield* Effect.promise(() => leases.markActive({ leaseId: input.requestId, hostMove: true }));
      yield* Effect.promise(() => leases.markActive({ leaseId: input.requestId, hostMove: true }));
      expect(yield* control.touch({ leaseId: input.requestId }, "host")).toEqual({
        kind: "touched",
      });
      expect(yield* Effect.promise(() => leases.findById(input.requestId))).toMatchObject({
        unwatchedMoves: 2,
      });
      expect(yield* control.touch({ leaseId: input.requestId })).toEqual({ kind: "touched" });
      expect(
        (yield* Effect.promise(() => leases.findById(input.requestId)))?.unwatchedMoves,
      ).toBeUndefined();
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "a heartbeat whose box is gone but saved pauses the lease so a resume brings it back",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      let provider: "running" | "released" | "missing" = "running";
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, {
          create: () => Effect.succeed({ provider: "e2b" as const, sandboxId: "sandbox" }),
          recoverCreate: () => Effect.succeed([]),
          fork: () => Effect.die("unexpected fork"),
          recoverFork: () => Effect.succeed([]),
          dispose: () => Effect.void,
          prepare: () =>
            Effect.succeed({
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: "c".repeat(40),
              artifactSha256: "b".repeat(64),
            }),
        }),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => manifest,
          load: async () => manifest,
          attach: async () => ({
            pairingUrl: "https://remote/pair#token=grant",
            remoteAccess: { origin: "https://remote", brokerToken: "private-broker" },
          }),
          touch: async () => provider,
        },
        leases,
      );
      expect(yield* control.provision(input)).toMatchObject({ kind: "ready" });
      yield* Effect.promise(() =>
        leases.claim({
          leaseId: input.requestId,
          owner: { environmentId: "remote", threadId: "thread" },
        }),
      );
      expect(yield* control.touch({ leaseId: input.requestId })).toEqual({ kind: "touched" });
      provider = "released";
      expect(yield* control.touch({ leaseId: input.requestId })).toEqual({
        kind: "refused",
        reason: "unknown",
        message: "The workspace is paused. Reconnect to continue.",
      });
      expect(yield* Effect.promise(() => leases.findById(input.requestId))).toMatchObject({
        state: "paused",
      });
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect.each(["attach", "touch"] as const)(
  "expired ready requests dispose instead of issuing %s effects",
  (action) =>
    Effect.gen(function* () {
      const store = yield* ProvisionOperationStore;
      const request = { ...manifest.request, retentionDeadline: "1960-01-01T00:00:00.000Z" };
      const calls: string[] = [];
      yield* store.advance(yield* store.accept(request), {
        kind: "ready",
        allocation: { kind: "direct", resource: { provider: "e2b", sandboxId: "expired" } },
        readiness: {
          environmentId: EnvironmentId.make("expired"),
          projectDir: "/private",
          sourceRevision: null,
          preparationHash: request.preparationHash,
          artifactSha256: "b".repeat(64),
          t3Revision: "c".repeat(40),
        },
      });
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, {
          create: () => Effect.die("Unexpected create"),
          recoverCreate: () => Effect.die("Unexpected recovery"),
          fork: () => Effect.die("Unexpected fork"),
          recoverFork: () => Effect.die("Unexpected recovery"),
          prepare: () => Effect.die("Unexpected prepare"),
          dispose: () =>
            Effect.sync(() => {
              calls.push("dispose");
            }),
        }),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => manifest,
          load: async () => manifest,
          attach: async () => {
            throw new Error("Expired attach must not issue a grant");
          },
          touch: async () => {
            throw new Error("Expired touch must not renew compute");
          },
        },
        createProvisionedLeaseRegistry(yield* SqlClient.SqlClient),
      );
      const result =
        action === "attach"
          ? yield* control.attach({ requestId: input.requestId })
          : yield* control.touch({ leaseId: input.requestId });
      expect(result.kind).toBe("refused");
      expect(calls).toEqual(["dispose"]);
      expect((yield* store.get(input.requestId)).state).toEqual({
        kind: "disposed",
        environmentId: "expired",
      });
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "upgrades a ready guest onto the pinned build once, reports current otherwise, and refuses unknown or concurrent requests",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      const next: ProvisionRuntimeArtifact = {
        ...manifest.localArtifact,
        path: "/private/next",
        sha256: "d".repeat(64),
        revision: "e".repeat(40),
      };
      let pinned: ProvisionRuntimeArtifact | null = manifest.localArtifact;
      const staged: ProvisionRuntimeArtifact[] = [];
      const prepared: ProvisionRuntimeArtifact[] = [];
      let hold: PromiseWithResolvers<void> | null = null;
      let entered = Promise.withResolvers<void>();
      const ports: ProvisionProviderPorts["Service"] = {
        create: () => Effect.succeed({ provider: "e2b" as const, sandboxId: "sandbox" }),
        recoverCreate: () => Effect.succeed([]),
        fork: () => Effect.die("unexpected fork"),
        recoverFork: () => Effect.succeed([]),
        dispose: () => Effect.void,
        // The guest converges on the last staged build, as the real runtimes do
        // from the runtime record, and reports that build back.
        prepare: () =>
          Effect.promise(async () => {
            const build = staged.at(-1) ?? manifest.localArtifact;
            prepared.push(build);
            if (hold) {
              entered.resolve();
              await hold.promise;
            }
            return {
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/private/operation/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: build.revision,
              artifactSha256: build.sha256,
            };
          }),
      };
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, ports),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          freeze: async () => manifest,
          load: async () => manifest,
          attach: async () => ({
            pairingUrl: "https://remote/pair#token=grant",
            remoteAccess: { origin: "https://remote", brokerToken: "private-broker" },
          }),
          touch: async () => "running" as const,
          pinnedRuntime: async () => pinned,
          setRuntime: async (_id, artifact) => {
            staged.push(artifact);
            return artifact;
          },
          prepare: ports.prepare,
          deliverFirstTurn: noRuntimePorts.deliverFirstTurn,
          readFirstTurn: noRuntimePorts.readFirstTurn,
          forgetFirstTurn: noRuntimePorts.forgetFirstTurn,
          listFirstTurns: noRuntimePorts.listFirstTurns,
        },
        leases,
      );
      expect(yield* control.provision(input)).toMatchObject({
        kind: "ready",
        environment: { t3Revision: "c".repeat(40) },
      });
      const request = {
        leaseId: input.requestId,
        sandboxId: "sandbox",
        environmentId: EnvironmentId.make("remote"),
      };
      for (const changed of [
        { leaseId: "9c1f2d6e-7d0a-4a7f-9d4e-2b1c3a5e7f90" },
        { sandboxId: "other" },
        { environmentId: EnvironmentId.make("other") },
      ]) {
        expect(yield* control.upgrade({ ...request, ...changed })).toEqual({
          kind: "refused",
          reason: "unknown",
          message: "This workspace could not be found. Upgrade was refused.",
        });
      }
      pinned = null;
      expect(yield* control.upgrade(request)).toMatchObject({
        kind: "refused",
        reason: "unconfigured",
      });
      pinned = manifest.localArtifact;
      expect(yield* control.upgrade(request)).toEqual({
        kind: "current",
        t3Revision: "c".repeat(40),
      });
      expect(prepared).toEqual([manifest.localArtifact]);

      pinned = next;
      hold = Promise.withResolvers<void>();
      const first = yield* Effect.forkChild(control.upgrade(request));
      yield* Effect.promise(() => entered.promise);
      expect(yield* control.upgrade(request)).toEqual({
        kind: "refused",
        reason: "busy",
        message: "This workspace is already being upgraded.",
      });
      hold.resolve();
      hold = null;
      expect(yield* Fiber.join(first)).toEqual({ kind: "upgraded", t3Revision: "e".repeat(40) });
      expect(staged).toEqual([next]);
      expect(prepared).toEqual([manifest.localArtifact, next]);
      expect((yield* store.get(input.requestId)).state).toMatchObject({
        kind: "ready",
        readiness: { artifactSha256: "d".repeat(64), t3Revision: "e".repeat(40) },
      });
      expect(yield* control.provision(input)).toMatchObject({
        kind: "ready",
        environment: { t3Revision: "e".repeat(40), artifactSha256: "d".repeat(64) },
      });
      expect(yield* control.upgrade(request)).toEqual({
        kind: "current",
        t3Revision: "e".repeat(40),
      });
      expect(prepared).toHaveLength(2);

      // A pause or resume that rewrites the operation mid-upgrade wins the
      // optimistic write. The caller is told to retry; the retry converges.
      const third = {
        ...next,
        path: "/private/third",
        sha256: "f".repeat(64),
        revision: "0".repeat(40),
      };
      pinned = third;
      hold = Promise.withResolvers<void>();
      entered = Promise.withResolvers<void>();
      const raced = yield* Effect.forkChild(control.upgrade(request));
      yield* Effect.promise(() => entered.promise);
      const during = yield* store.get(input.requestId);
      expect((yield* store.advance(during, during.state)).changed).toBe(true);
      hold.resolve();
      hold = null;
      expect(yield* Fiber.join(raced)).toEqual({
        kind: "refused",
        reason: "busy",
        message: "This workspace changed while it was being upgraded. Try again.",
      });
      expect((yield* store.get(input.requestId)).state).toMatchObject({
        readiness: { artifactSha256: "d".repeat(64) },
      });
      expect(yield* control.upgrade(request)).toEqual({
        kind: "upgraded",
        t3Revision: "0".repeat(40),
      });
      expect((yield* store.get(input.requestId)).state).toMatchObject({
        readiness: { artifactSha256: "f".repeat(64), t3Revision: "0".repeat(40) },
      });

      yield* Effect.promise(() => leases.markMissing(input.requestId));
      expect(yield* control.upgrade(request)).toMatchObject({ kind: "refused", reason: "missing" });
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

const chatInput = Schema.decodeSync(EnvironmentProvisionInput)({
  requestId: "7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  provider: "namespace",
  providerInstanceId: "codex",
});
const chatManifest = Schema.decodeUnknownSync(ProvisionPreparationManifest)({
  ...manifest,
  input: chatInput,
  request: {
    ...chatInput,
    tenantId: "tenant",
    size: "m",
    image: "tahoe-slim",
    region: "iad",
    idleTimeoutMinutes: 30,
    engine: "instance",
    sourceRevision: null,
    preparationHash: "a".repeat(64),
  },
  preparation: {
    ...manifest.preparation,
    requestId: chatInput.requestId,
    root: "/Volumes/t3/root",
  },
});

it.effect(
  "an instance-engine chat upgrades only while active and holding its box, and a heartbeat that cannot hold it only renews",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProvisionOperationStore;
      const leases = createProvisionedLeaseRegistry(sql);
      let prepared = 0;
      let held = false;
      const ports: ProvisionProviderPorts["Service"] = {
        create: () =>
          Effect.succeed({
            provider: "namespace" as const,
            engine: "instance" as const,
            chatId: chatInput.requestId,
          }),
        recoverCreate: () => Effect.succeed([]),
        fork: () => Effect.die("unexpected fork"),
        recoverFork: () => Effect.succeed([]),
        dispose: () => Effect.void,
        prepare: () =>
          Effect.sync(() => {
            prepared += 1;
            return {
              environmentId: EnvironmentId.make("remote"),
              projectDir: "/Volumes/t3/root/workspace",
              sourceRevision: null,
              preparationHash: "a".repeat(64),
              t3Revision: prepared === 1 ? "c".repeat(40) : "e".repeat(40),
              artifactSha256: prepared === 1 ? "b".repeat(64) : "d".repeat(64),
            };
          }),
      };
      const provisioning = yield* Provisioning.make.pipe(
        Effect.provideService(ProvisionProviderPorts, ports),
      );
      const control = makeProvisionControl(
        store,
        provisioning,
        {
          ...noRuntimePorts,
          freeze: async () => chatManifest,
          load: async () => chatManifest,
          attach: async () => ({
            pairingUrl: "https://remote/pair#token=grant",
            remoteAccess: { origin: "https://remote", brokerToken: "private-broker" },
          }),
          // The Mac is gone but the chat was saved.
          touch: async () => "released" as const,
          pinnedRuntime: async () => ({
            ...chatManifest.localArtifact,
            sha256: "d".repeat(64),
            revision: "e".repeat(40),
          }),
          setRuntime: async (_id, artifact) => artifact,
          prepare: ports.prepare,
          holdBox: async () => {
            if (held) return null;
            held = true;
            return () => {
              held = false;
            };
          },
        },
        leases,
      );
      expect(yield* control.provision(chatInput)).toMatchObject({ kind: "ready" });
      const request = {
        leaseId: chatInput.requestId,
        sandboxId: chatInput.requestId,
        environmentId: EnvironmentId.make("remote"),
      };
      yield* Effect.promise(() =>
        leases.claim({
          leaseId: chatInput.requestId,
          owner: { environmentId: "remote", threadId: "thread" },
        }),
      );

      held = true;
      expect(yield* control.touch({ leaseId: chatInput.requestId })).toEqual({ kind: "touched" });
      expect(yield* control.upgrade(request)).toMatchObject({ kind: "refused", reason: "busy" });
      held = false;
      expect(
        yield* Effect.promise(() => leases.findById(chatInput.requestId)),
        "a heartbeat during another operation leaves the box to it",
      ).toMatchObject({ state: "active" });

      expect(yield* control.touch({ leaseId: chatInput.requestId })).toMatchObject({
        kind: "refused",
        message: "The workspace is paused. Reconnect to continue.",
      });
      expect(yield* control.upgrade(request)).toMatchObject({ kind: "refused" });
      expect(prepared, "a paused chat's Mac is not reopened by an upgrade").toBe(1);
    }).pipe(
      Effect.provide(
        ProvisionOperationStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("saves each launch before the next one routes, so two at once take two accounts", () =>
  Effect.gen(function* () {
    const actual = yield* ProvisionOperationStore;
    const saved = new Set<string>();
    const store = {
      ...actual,
      accept: (request: Parameters<typeof actual.accept>[0]) =>
        actual
          .accept(request)
          .pipe(Effect.tap(() => Effect.sync(() => saved.add(request.providerInstanceId)))),
    };
    const provisioning = yield* Provisioning.make.pipe(
      Effect.provideService(ProvisionOperationStore, store),
      Effect.provideService(ProvisionProviderPorts, {
        create: () => Effect.never,
        recoverCreate: () => Effect.succeed([]),
        fork: () => Effect.die("Unexpected fork"),
        recoverFork: () => Effect.succeed([]),
        dispose: () => Effect.void,
        prepare: () => Effect.die("Unexpected prepare"),
      }),
    );
    const routed: string[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    let bothRouted!: () => void;
    const routedTwice = new Promise<void>((resolve) => (bothRouted = resolve));
    const control = makeProvisionControl(
      store,
      provisioning,
      {
        ...noRuntimePorts,
        // Routes like the host: to the first account no saved request runs on.
        freeze: async (launch) => {
          const account = ["codex_ac1", "codex_ac3"].find((id) => !saved.has(id))!;
          const order = routed.push(account);
          if (order === 1) await firstHeld;
          if (order === 2) bothRouted();
          return {
            ...manifest,
            input: launch,
            request: {
              ...manifest.request,
              requestId: launch.requestId,
              providerInstanceId: account,
            },
            preparation: { ...manifest.preparation, requestId: launch.requestId },
          };
        },
        load: async () => manifest,
        attach: async () => {
          throw new Error("Unexpected attach");
        },
        touch: async () => "running" as const,
      },
      createProvisionedLeaseRegistry(yield* SqlClient.SqlClient),
    );
    // Started at once, a launch runs until it waits: on the first's freeze, or on routing.
    const launch = (requestId: string) =>
      control
        .provision(decodeInput({ ...input, requestId }))
        .pipe(Effect.forkChild({ startImmediately: true }));
    const first = yield* launch("0b9f7d2e-5a43-4c8e-9f1a-2d6b8c4e7a01");
    const second = yield* launch("0b9f7d2e-5a43-4c8e-9f1a-2d6b8c4e7a02");
    expect(routed, "the second launch waits while the first is unsaved").toEqual(["codex_ac1"]);
    releaseFirst();
    yield* Effect.promise(() => routedTwice);
    expect(routed).toEqual(["codex_ac1", "codex_ac3"]);
    yield* Fiber.interruptAll([first, second]);
  }).pipe(
    Effect.provide(
      ProvisionOperationStore.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
