import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DurableProvisionRequest,
  type ProvisionAllocation,
  type ProvisionOperationState,
  type ProvisionOperation,
  type ProvisionReadiness,
  type ProvisionResource,
  provisionSandboxId,
} from "@t3tools/contracts/environmentProvisioning";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProvisionOperationStore } from "./ProvisionOperationStore.ts";
import { Provisioning, ProvisionProviderError, ProvisionProviderPorts } from "./Provisioning.ts";

const decodeRequest = Schema.decodeUnknownEffect(DurableProvisionRequest);

const request = Schema.decodeSync(DurableProvisionRequest)({
  requestId: "908e75d5-01ec-483f-9858-3ac1fa8c7b23",
  provider: "e2b",
  providerInstanceId: "codex",
  repository: "example/app",
  branch: "main",
  sourceRevision: "a".repeat(40),
  preparationHash: "b".repeat(64),
  templateId: "prepared-template",
  strategy: "fork",
});
const parent = { provider: "e2b", sandboxId: "parent-1" } as const;
/** Every allocation these tests issue goes out at the test clock's start. */
const issuedAtClockStart = "1970-01-01T00:00:00.000Z";
const child = { provider: "e2b", sandboxId: "child-1" } as const;
const allocation: ProvisionAllocation = { kind: "fork", parent, resource: child };
const readiness: ProvisionReadiness = {
  environmentId: EnvironmentId.make("stable-environment"),
  projectDir: "/home/user/work/app",
  sourceRevision: "a".repeat(40),
  preparationHash: "b".repeat(64),
  t3Revision: "c".repeat(40),
  artifactSha256: "f".repeat(64),
};
function provider(failAt?: "create" | "fork" | "prepare") {
  const resources: ProvisionResource[] = [];
  let createCount = 0;
  let forkCount = 0;
  let ready: ProvisionReadiness = readiness;
  let failed = false;
  const fail = () =>
    new ProvisionProviderError({ message: "Response lost after provider committed" });
  const ports: ProvisionProviderPorts["Service"] = {
    create: () =>
      Effect.gen(function* () {
        createCount += 1;
        resources.push(parent);
        if (failAt === "create" && !failed) {
          failed = true;
          return yield* fail();
        }
        return parent;
      }),
    recoverCreate: () => Effect.succeed([...resources]),
    fork: () =>
      Effect.gen(function* () {
        forkCount += 1;
        resources.push(child);
        if (failAt === "fork" && !failed) {
          failed = true;
          return yield* fail();
        }
        return child;
      }),
    recoverFork: () => Effect.succeed(resources.filter((resource) => resource.provider === "e2b")),
    dispose: () => Effect.void,
    prepare: () =>
      Effect.gen(function* () {
        if (failAt === "prepare" && !failed) {
          failed = true;
          return yield* fail();
        }
        return ready;
      }),
  };
  return {
    ports,
    resources,
    setReadiness: (value: ProvisionReadiness) => {
      ready = value;
    },
    counts: () => ({ creates: createCount, forks: forkCount }),
  };
}
const makeLayer = (file: string, ports: ProvisionProviderPorts["Service"]) =>
  Provisioning.layer.pipe(
    Layer.provideMerge(ProvisionOperationStore.layer),
    Layer.provide(Layer.succeed(ProvisionProviderPorts, ports)),
    Layer.provide(SqlitePersistence.layerFromPath(file)),
    Layer.provide(NodeServices.layer),
  );
/** A prepare that holds until released, recording how often it began and whether it was interrupted. */
const preparationGate = Effect.fn("test.preparationGate")(function* () {
  const p = provider();
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const disposed: ProvisionResource[] = [];
  let entries = 0;
  let interrupted = false;
  const ports: ProvisionProviderPorts["Service"] = {
    ...p.ports,
    dispose: (_operation, resource) =>
      Effect.sync(() => {
        disposed.push(resource);
      }),
    prepare: () =>
      Effect.gen(function* () {
        entries += 1;
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        return readiness;
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
      ),
  };
  return {
    ports,
    entered,
    release,
    disposed,
    resources: p.resources,
    observed: () => ({ entries, interrupted }),
  };
});
const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "provision-operation-" }),
    "state.sqlite",
  );
});
const ensure = Effect.fn("test.ensureProvision")(function* (input = request) {
  return yield* (yield* Provisioning).ensure(input);
});

describe("durable cloud provisioning", () => {
  it.effect.each(["create", "fork", "prepare"] as const)(
    "recovers a lost %s response after SQLite restart",
    (failure) =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const p = provider(failure);
        const first = yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
        expect(first.state.kind).toBe(failure === "prepare" ? "preparing" : "allocation_unknown");
        const resumed = yield* Effect.all([ensure(), ensure(), ensure()], { concurrency: 3 }).pipe(
          Effect.provide(makeLayer(file, p.ports)),
          Effect.scoped,
        );
        const final = yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
        expect(final.state).toEqual({ kind: "ready", allocation, readiness });
        expect(p.counts()).toEqual({ creates: 1, forks: 1 });
        expect(resumed.every((operation) => operation.requestHash === final.requestHash)).toBe(
          true,
        );
        expect(p.resources).toEqual([parent, child]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const boundaries: ProvisionOperationState[] = [
    { kind: "create_issued", issuedAt: issuedAtClockStart },
    { kind: "parent_allocated", parent },
    { kind: "fork_issued", parent, issuedAt: issuedAtClockStart },
    { kind: "allocated", allocation },
    { kind: "preparing", allocation, lastError: null },
    { kind: "ready", allocation, readiness },
  ];
  it.effect.each(boundaries)("resumes persisted $kind without repeating allocation", (state) =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      p.resources.push(parent);
      if (state.kind !== "create_issued" && state.kind !== "parent_allocated")
        p.resources.push(child);
      yield* Effect.gen(function* () {
        const store = yield* ProvisionOperationStore;
        yield* store.advance(yield* store.accept(request), state);
      }).pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      const result = yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      expect(result.state).toEqual({ kind: "ready", allocation, readiness });
      expect(p.counts()).toEqual({
        creates: 0,
        forks: state.kind === "create_issued" || state.kind === "parent_allocated" ? 1 : 0,
      });
      expect(p.resources).toEqual([parent, child]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports how long each provisioning phase took", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      const logs: { message: unknown; annotations: Readonly<Record<string, unknown>> }[] = [];
      const logger = Logger.make(({ fiber, message }) => {
        logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
      });
      const result = yield* ensure().pipe(
        Effect.provide(
          Layer.merge(
            makeLayer(file, p.ports),
            Logger.layer([logger], { mergeWithExisting: false }),
          ),
        ),
        Effect.scoped,
      );
      expect(result.state.kind).toBe("ready");
      const phases = logs
        .filter((log) => Array.isArray(log.message) && log.message[0] === "provision phase")
        .map((log) => log.annotations);
      expect(phases.map((phase) => phase.phase)).toEqual(
        expect.arrayContaining(["allocate.create", "allocate.fork", "prepare"]),
      );
      for (const phase of phases) {
        expect(phase.requestId).toBe(request.requestId);
        expect(phase.provider).toBe("e2b");
        expect(typeof phase.durationMs).toBe("number");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("logs why a provisioning phase failed", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider("prepare");
      const logs: { message: unknown; annotations: Readonly<Record<string, unknown>> }[] = [];
      const logger = Logger.make(({ fiber, message }) => {
        logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
      });
      yield* ensure().pipe(
        Effect.provide(
          Layer.merge(
            makeLayer(file, p.ports),
            Logger.layer([logger], { mergeWithExisting: false }),
          ),
        ),
        Effect.scoped,
      );
      const prepare = logs
        .filter((log) => Array.isArray(log.message) && log.message[0] === "provision phase")
        .map(({ annotations: { durationMs: _, ...phase } }) => phase)
        .filter((phase) => phase.phase === "prepare");
      expect(prepare).toEqual([
        {
          requestId: request.requestId,
          provider: "e2b",
          phase: "prepare",
          failed: true,
          errorTag: "ProvisionProviderError",
          error: "Response lost after provider committed",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a fork parent that cannot be killed does not block the ready child", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      const disposed: ProvisionResource[] = [];
      const ports = {
        ...p.ports,
        dispose: (_op: ProvisionOperation, resource: ProvisionResource) =>
          Effect.sync(() => disposed.push(resource)).pipe(
            Effect.andThen(Effect.fail(new ProvisionProviderError({ message: "Kill failed" }))),
          ),
      };
      const result = yield* ensure().pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
      expect(result.state).toEqual({ kind: "ready", allocation, readiness });
      expect(disposed).toEqual([parent]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an uncertain create unresolved through empty and ambiguous discovery", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider("create");
      yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      p.resources.splice(0);
      for (let retry = 0; retry < 3; retry += 1) {
        const result = yield* ensure().pipe(
          Effect.provide(makeLayer(file, p.ports)),
          Effect.scoped,
        );
        expect(result.state).toEqual({
          kind: "allocation_unknown",
          allocation: { kind: "create", issuedAt: issuedAtClockStart },
          reason: "No matching resource is observable yet",
        });
      }
      p.resources.push(parent, { provider: "e2b", sandboxId: "ambiguous-parent" });
      const ambiguous = yield* ensure().pipe(
        Effect.provide(makeLayer(file, p.ports)),
        Effect.scoped,
      );
      expect(ambiguous.state).toEqual({
        kind: "allocation_unknown",
        allocation: { kind: "create", issuedAt: issuedAtClockStart },
        reason: "More than one matching resource exists",
      });
      expect(p.counts()).toEqual({ creates: 1, forks: 0 });
      p.resources.splice(1);
      const recovered = yield* ensure().pipe(
        Effect.provide(makeLayer(file, p.ports)),
        Effect.scoped,
      );
      expect(recovered.state.kind).toBe("ready");
      expect(p.resources).toEqual([parent, child]);
      expect(p.counts()).toEqual({ creates: 1, forks: 1 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not treat a visible parent as the child of an uncertain fork", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider("fork");
      yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      p.resources.splice(1);
      const missing = yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      expect(missing.state).toEqual({
        kind: "allocation_unknown",
        allocation: { kind: "fork", parent, issuedAt: issuedAtClockStart },
        reason: "No matching resource is observable yet",
      });
      p.resources.push(child, { provider: "e2b", sandboxId: "extra-child" });
      const ambiguous = yield* ensure().pipe(
        Effect.provide(makeLayer(file, p.ports)),
        Effect.scoped,
      );
      expect(ambiguous.state.kind).toBe("allocation_unknown");
      p.resources.splice(2);
      const recovered = yield* ensure().pipe(
        Effect.provide(makeLayer(file, p.ports)),
        Effect.scoped,
      );
      expect(recovered.state).toEqual({ kind: "ready", allocation, readiness });
      expect(p.counts()).toEqual({ creates: 1, forks: 1 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects changed intent and keeps mismatched preparation unready", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      p.setReadiness({ ...readiness, sourceRevision: "d".repeat(40) });
      const blocked = yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      expect(blocked.state).toEqual({
        kind: "preparing",
        allocation,
        lastError: "Prepared content does not match the immutable request",
      });
      const changed = yield* ensure({ ...request, preparationHash: "e".repeat(64) }).pipe(
        Effect.flip,
        Effect.provide(makeLayer(file, p.ports)),
        Effect.scoped,
      );
      expect(changed).toMatchObject({
        _tag: "ProvisionRequestConflict",
        requestId: request.requestId,
      });
      p.setReadiness(readiness);
      const fixed = yield* ensure().pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      expect(fixed.state).toEqual({ kind: "ready", allocation, readiness });
      expect(p.counts()).toEqual({ creates: 1, forks: 1 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("concurrent callers share one preparation", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const gate = yield* preparationGate();
      yield* Effect.gen(function* () {
        const first = yield* Effect.forkChild(ensure());
        yield* Deferred.await(gate.entered);
        const second = yield* Effect.forkChild(ensure());
        yield* Deferred.succeed(gate.release, undefined);
        const results = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
        for (const result of results)
          expect(result.state).toEqual({ kind: "ready", allocation, readiness });
      }).pipe(Effect.provide(makeLayer(file, gate.ports)), Effect.scoped);
      expect(gate.observed()).toEqual({ entries: 1, interrupted: false });
      expect(gate.resources).toEqual([parent, child]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves a Namespace resource by stable request identity without an E2B fork", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const input = yield* decodeRequest({
        ...request,
        provider: "namespace",
        creator: "user-test",
        tenantId: "tenant-test",
        size: "m",
        image: "macos-image",
        region: "iad",
        idleTimeoutMinutes: 30,
      });
      const resource: ProvisionResource = {
        provider: "namespace",
        devboxId: "devbox-1",
        devboxName: `t3-${request.requestId}`,
        instanceId: "mac-1",
        region: "iad",
        workspaceDir: "/Users/runner/workspaces/app",
      };
      let creations = 0;
      const ports: ProvisionProviderPorts["Service"] = {
        create: () =>
          Effect.gen(function* () {
            creations += 1;
            return yield* new ProvisionProviderError({ message: "CLI response lost" });
          }),
        recoverCreate: () => Effect.succeed([resource]),
        fork: () => Effect.die("Namespace cannot fork E2B"),
        recoverFork: () => Effect.die("Namespace cannot recover E2B forks"),
        dispose: () => Effect.void,
        prepare: () => Effect.succeed({ ...readiness, projectDir: resource.workspaceDir }),
      };
      const uncertain = yield* ensure(input).pipe(
        Effect.provide(makeLayer(file, ports)),
        Effect.scoped,
      );
      expect(uncertain.state.kind).toBe("allocation_unknown");
      const recovered = yield* ensure(input).pipe(
        Effect.provide(makeLayer(file, ports)),
        Effect.scoped,
      );
      expect(recovered.state).toEqual({
        kind: "ready",
        allocation: { kind: "direct", resource },
        readiness: { ...readiness, projectDir: resource.workspaceDir },
      });
      expect(creations).toBe(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retains a mismatched provider resource for cleanup", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const resource: ProvisionResource = {
        provider: "namespace",
        devboxId: "unexpected-devbox",
        devboxName: "unexpected-name",
        instanceId: "unexpected-instance",
        region: "iad",
        workspaceDir: "/Users/runner/workspaces",
      };
      const ports = { ...provider().ports, create: () => Effect.succeed(resource) };
      const result = yield* ensure().pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
      expect(result.state).toEqual({
        kind: "failed",
        reason: "Provider returned a resource of another kind",
        resource,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.effect("cancel fences an unissued intent and never creates or prepares it", () =>
  Effect.gen(function* () {
    const file = yield* temporaryDatabase;
    const p = provider();
    yield* Effect.gen(function* () {
      const store = yield* ProvisionOperationStore;
      const service = yield* Provisioning;
      yield* store.accept(request);
      expect((yield* service.cancel(request.requestId)).state).toEqual({ kind: "disposed" });
      expect((yield* service.ensure(request)).state).toEqual({ kind: "disposed" });
      expect(p.counts()).toEqual({ creates: 0, forks: 0 });
    }).pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("cancel keeps uncertain allocation unresolved until recovery can confirm cleanup", () =>
  Effect.gen(function* () {
    const file = yield* temporaryDatabase;
    const p = provider();
    const disposed: string[] = [];
    const ports = {
      ...p.ports,
      dispose: (_operation: ProvisionOperation, resource: ProvisionResource) =>
        Effect.sync(() => {
          disposed.push(provisionSandboxId(resource));
        }),
    };
    yield* Effect.gen(function* () {
      const store = yield* ProvisionOperationStore;
      const operation = yield* store.accept(request);
      yield* store.advance(operation, {
        kind: "fork_issued",
        parent,
        issuedAt: issuedAtClockStart,
      });
      p.resources.push(parent);
      const result = yield* (yield* Provisioning).cancel(request.requestId);
      expect(result.state.kind).toBe("cancel_requested");
      expect(disposed).toEqual([parent.sandboxId]);
    }).pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
    p.resources.push(child);
    yield* Effect.gen(function* () {
      const service = yield* Provisioning;
      expect((yield* service.cancel(request.requestId)).state).toEqual({ kind: "disposed" });
      expect((yield* service.ensure(request)).state).toEqual({ kind: "disposed" });
    }).pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
    expect(disposed).toContain(child.sandboxId);
    expect(p.counts()).toEqual({ creates: 0, forks: 0 });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "concurrent cancellation cleans known fork identities and retains a failed cleanup for retry",
  () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      let fail = false;
      const disposed = new Set<string>();
      const ports = {
        ...p.ports,
        dispose: (_operation: ProvisionOperation, resource: ProvisionResource) =>
          Effect.gen(function* () {
            if (fail) {
              fail = false;
              return yield* new ProvisionProviderError({ message: "Cleanup reply lost" });
            }
            disposed.add(provisionSandboxId(resource));
          }),
      };
      yield* Effect.gen(function* () {
        const service = yield* Provisioning;
        yield* service.ensure(request);
        disposed.clear();
        fail = true;
        expect((yield* service.cancel(request.requestId)).state).toMatchObject({
          kind: "cancel_requested",
          lastError: "Cleanup reply lost",
        });
        const results = yield* Effect.all(
          [service.cancel(request.requestId), service.cancel(request.requestId)],
          { concurrency: "unbounded" },
        );
        expect(results.every((result) => result.state.kind === "disposed")).toBe(true);
        expect([...disposed].sort()).toEqual([parent.sandboxId, child.sandboxId].sort());
        expect(p.counts()).toEqual({ creates: 1, forks: 1 });
      }).pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an immutable retention deadline survives restart and rejects a changed deadline", () =>
  Effect.gen(function* () {
    const file = yield* temporaryDatabase;
    const p = provider();
    const bounded = { ...request, retentionDeadline: "2099-01-01T00:00:00.000Z" };
    const first = yield* ensure(bounded).pipe(
      Effect.provide(makeLayer(file, p.ports)),
      Effect.scoped,
    );
    const replay = yield* ensure(bounded).pipe(
      Effect.provide(makeLayer(file, p.ports)),
      Effect.scoped,
    );
    expect(replay.requestHash).toBe(first.requestHash);
    expect(replay.state).toEqual(first.state);
    const changed = yield* ensure({
      ...bounded,
      retentionDeadline: "2099-01-02T00:00:00.000Z",
    }).pipe(Effect.result, Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
    expect(changed).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProvisionRequestConflict" },
    });
    expect(p.counts()).toEqual({ creates: 1, forks: 1 });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { kind: "intent" },
  { kind: "parent_allocated", parent },
  { kind: "allocated", allocation },
  { kind: "preparing", allocation, lastError: null },
  { kind: "ready", allocation, readiness },
] satisfies ProvisionOperationState[])(
  "expired $kind reconciles cleanup without create, fork or preparation",
  (state) =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      const disposed: ProvisionResource[] = [];
      const ports = {
        ...p.ports,
        prepare: () => Effect.die("Expired preparation must not run"),
        dispose: (_op: ProvisionOperation, resource: ProvisionResource) =>
          Effect.sync(() => {
            disposed.push(resource);
          }),
      };
      const bounded = { ...request, retentionDeadline: "1960-01-01T00:00:00.000Z" };
      yield* Effect.gen(function* () {
        const store = yield* ProvisionOperationStore;
        yield* store.advance(yield* store.accept(bounded), state);
      }).pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
      const result = yield* ensure(bounded).pipe(
        Effect.provide(makeLayer(file, ports)),
        Effect.scoped,
      );
      expect(result.state).toEqual(
        state.kind === "ready"
          ? { kind: "disposed", environmentId: "stable-environment" }
          : { kind: "disposed" },
      );
      expect(p.counts()).toEqual({ creates: 0, forks: 0 });
      expect(disposed).toEqual(
        state.kind === "intent"
          ? []
          : state.kind === "parent_allocated"
            ? [parent]
            : [child, parent],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "expired uncertain allocation remains cancellable until provider recovery identifies its resource",
  () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      const bounded = { ...request, retentionDeadline: "1960-01-01T00:00:00.000Z" };
      yield* Effect.gen(function* () {
        const store = yield* ProvisionOperationStore;
        yield* store.advance(yield* store.accept(bounded), {
          kind: "create_issued",
          issuedAt: issuedAtClockStart,
        });
      }).pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped);
      expect(
        (yield* ensure(bounded).pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped)).state
          .kind,
      ).toBe("cancel_requested");
      p.resources.push(parent);
      expect(
        (yield* ensure(bounded).pipe(Effect.provide(makeLayer(file, p.ports)), Effect.scoped)).state
          .kind,
      ).toBe("disposed");
      expect(p.counts()).toEqual({ creates: 0, forks: 0 });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "failed provider retention proof cancels and disposes the already allocated resource",
  () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const p = provider();
      const disposed: ProvisionResource[] = [];
      const ports = {
        ...p.ports,
        prepare: () =>
          Effect.fail(
            new ProvisionProviderError({
              message: "Provider deadline exceeds cap",
              retentionFailed: true,
            }),
          ),
        dispose: (_op: ProvisionOperation, resource: ProvisionResource) =>
          Effect.sync(() => {
            disposed.push(resource);
          }),
      };
      expect(
        (yield* ensure().pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped)).state,
      ).toEqual({ kind: "disposed" });
      expect(disposed).toEqual([parent, child, parent]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

describe("an allocation whose outcome a crash lost", () => {
  const issuedAt = "2026-09-26T08:00:00.000Z";
  const minutesAfterIssue = (minutes: number) =>
    TestClock.setTime(Date.parse(issuedAt) + minutes * 60_000);
  const recording = () => {
    const p = provider();
    const disposed: ProvisionResource[] = [];
    const ports: ProvisionProviderPorts["Service"] = {
      ...p.ports,
      dispose: (_operation, resource) =>
        Effect.sync(() => {
          disposed.push(resource);
        }),
    };
    return { p, ports, disposed };
  };
  const inService = <A, E>(
    file: string,
    ports: ProvisionProviderPorts["Service"],
    effect: Effect.Effect<A, E, Provisioning | ProvisionOperationStore>,
  ) => effect.pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
  const seedForkIssued = (file: string, ports: ProvisionProviderPorts["Service"]) =>
    inService(
      file,
      ports,
      Effect.gen(function* () {
        const store = yield* ProvisionOperationStore;
        yield* store.advance(yield* store.accept(request), {
          kind: "fork_issued",
          parent,
          issuedAt,
        });
      }),
    );
  const reconcile = Effect.gen(function* () {
    yield* (yield* Provisioning).reconcile;
    return yield* (yield* ProvisionOperationStore).get(request.requestId);
  });
  const dispose = Effect.gen(function* () {
    return yield* (yield* Provisioning).cancel(request.requestId);
  });

  it.effect("reconcile adopts the forked child and a retry finishes preparing it", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { p, ports } = recording();
      yield* seedForkIssued(file, ports);
      p.resources.push(parent, child);
      yield* minutesAfterIssue(11);
      expect((yield* inService(file, ports, reconcile)).state).toEqual({
        kind: "allocated",
        allocation,
      });
      expect((yield* inService(file, ports, ensure())).state).toEqual({
        kind: "ready",
        allocation,
        readiness,
      });
      expect(p.counts()).toEqual({ creates: 0, forks: 0 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("dispose kills the forked child the host never recorded", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { p, ports, disposed } = recording();
      yield* seedForkIssued(file, ports);
      p.resources.push(parent, child);
      yield* minutesAfterIssue(1);
      expect((yield* inService(file, ports, dispose)).state).toEqual({ kind: "disposed" });
      expect(disposed).toEqual([parent, child]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["reconcile", "dispose"] as const)(
    "%s settles a fork whose child never appeared once its outcome has settled",
    (action) =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const { ports, disposed } = recording();
        yield* seedForkIssued(file, ports);
        yield* minutesAfterIssue(21);
        const result = yield* inService(file, ports, action === "reconcile" ? reconcile : dispose);
        expect(result.state).toEqual({ kind: "disposed" });
        expect(disposed).toEqual([parent]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reconcile settles a row recorded before issue times were kept", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { ports, disposed } = recording();
      yield* inService(
        file,
        ports,
        Effect.gen(function* () {
          yield* (yield* ProvisionOperationStore).accept(request);
        }),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE provision_operations
          SET state_json = '{"kind":"fork_issued","parent":{"provider":"e2b","sandboxId":"parent-1"}}'`;
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)), Effect.scoped);
      yield* minutesAfterIssue(0);
      expect((yield* inService(file, ports, reconcile)).state).toEqual({ kind: "disposed" });
      expect(disposed).toEqual([parent]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a fork whose child may still appear keeps waiting", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { p, ports, disposed } = recording();
      yield* seedForkIssued(file, ports);
      p.resources.push(parent);
      yield* minutesAfterIssue(19);
      expect((yield* inService(file, ports, reconcile)).state).toEqual({
        kind: "allocation_unknown",
        allocation: { kind: "fork", parent, issuedAt },
        reason: "No matching resource is observable yet",
      });
      expect((yield* inService(file, ports, dispose)).state).toEqual({
        kind: "cancel_requested",
        recovery: { kind: "fork", parent, issuedAt },
        resources: [parent],
        lastError: "Allocation outcome remains unknown; cleanup is not confirmed.",
      });
      expect(disposed).toEqual([parent]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reconcile leaves a fork this process is still waiting on to its answer", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { p } = recording();
      const forking = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const ports: ProvisionProviderPorts["Service"] = {
        ...p.ports,
        fork: (operation, from) =>
          Deferred.succeed(forking, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.andThen(p.ports.fork(operation, from)),
          ),
      };
      yield* TestClock.setTime(Date.parse(issuedAt));
      yield* inService(
        file,
        ports,
        Effect.gen(function* () {
          const pending = yield* Effect.forkChild(ensure());
          yield* Deferred.await(forking);
          yield* TestClock.adjust("30 seconds");
          const store = yield* ProvisionOperationStore;
          const before = yield* store.get(request.requestId);
          yield* (yield* Provisioning).reconcile;
          const after = yield* store.get(request.requestId);
          expect(after.state).toEqual({ kind: "fork_issued", parent, issuedAt });
          expect(after.revision).toBe(before.revision);
          yield* Deferred.succeed(answer, undefined);
          expect((yield* Fiber.join(pending)).state).toEqual({
            kind: "ready",
            allocation,
            readiness,
          });
        }),
      );
      expect(p.counts()).toEqual({ creates: 1, forks: 1 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reconcile skips an unreadable row and settles one with an unreadable issue time", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { ports, disposed } = recording();
      const unreadable = { ...request, requestId: "0b7f5d0e-5c3a-4c1e-9d1a-2f4b8e6c7a91" };
      yield* inService(
        file,
        ports,
        Effect.gen(function* () {
          const store = yield* ProvisionOperationStore;
          yield* store.accept(request);
          yield* store.accept(yield* decodeRequest(unreadable));
        }),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE provision_operations
          SET state_json = '{"kind":"fork_issued","parent":{"provider":"e2b","sandboxId":"parent-1"},"issuedAt":"not a time"}'
          WHERE request_id = ${request.requestId}`;
        yield* sql`UPDATE provision_operations SET state_json = '{"kind":"fork_issued"}'
          WHERE request_id = ${unreadable.requestId}`;
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)), Effect.scoped);
      yield* minutesAfterIssue(0);
      expect((yield* inService(file, ports, reconcile)).state).toEqual({ kind: "disposed" });
      expect(disposed).toEqual([parent]);
      const untouched = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`SELECT state_json AS state FROM provision_operations
          WHERE request_id = ${unreadable.requestId}`;
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(file)), Effect.scoped);
      expect(untouched).toEqual([{ state: '{"kind":"fork_issued"}' }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a fork call that never answers is abandoned before its outcome settles", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const { p } = recording();
      const forking = yield* Deferred.make<void>();
      const ports: ProvisionProviderPorts["Service"] = {
        ...p.ports,
        fork: () => Deferred.succeed(forking, undefined).pipe(Effect.andThen(Effect.never)),
      };
      yield* TestClock.setTime(Date.parse(issuedAt));
      const pending = yield* inService(file, ports, ensure()).pipe(Effect.forkChild);
      yield* Deferred.await(forking);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 minutes");
      expect((yield* Fiber.join(pending)).state).toEqual({
        kind: "allocation_unknown",
        allocation: { kind: "fork", parent, issuedAt },
        reason: "The provider did not answer in time; recover the allocation before proceeding",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("the host drives an accepted request to its end", () => {
  const inService = <A, E>(
    file: string,
    ports: ProvisionProviderPorts["Service"],
    effect: Effect.Effect<A, E, Provisioning | ProvisionOperationStore>,
  ) => effect.pipe(Effect.provide(makeLayer(file, ports)), Effect.scoped);
  const stored = Effect.gen(function* () {
    return (yield* (yield* ProvisionOperationStore).get(request.requestId)).state;
  });

  it.effect(
    "a caller that leaves mid-prepare leaves it running, and the next caller joins it",
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        const gate = yield* preparationGate();
        yield* inService(
          file,
          gate.ports,
          Effect.gen(function* () {
            const leaving = yield* Effect.forkChild(ensure());
            yield* Deferred.await(gate.entered);
            yield* Fiber.interrupt(leaving);
            const returning = yield* Effect.forkChild(ensure());
            yield* Deferred.succeed(gate.release, undefined);
            expect((yield* Fiber.join(returning)).state).toEqual({
              kind: "ready",
              allocation,
              readiness,
            });
          }),
        );
        expect(gate.observed()).toEqual({ entries: 1, interrupted: false });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a host restart mid-prepare resumes on the next reconcile", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const before = yield* preparationGate();
      yield* inService(
        file,
        before.ports,
        Effect.gen(function* () {
          yield* Effect.forkChild(ensure());
          yield* Deferred.await(before.entered);
        }),
      );
      const after = yield* preparationGate();
      yield* inService(
        file,
        after.ports,
        Effect.gen(function* () {
          expect(yield* stored).toEqual({ kind: "preparing", allocation, lastError: null });
          yield* (yield* Provisioning).reconcile;
          yield* Deferred.await(after.entered);
          yield* Deferred.succeed(after.release, undefined);
          expect((yield* ensure()).state).toEqual({ kind: "ready", allocation, readiness });
        }),
      );
      expect(after.observed()).toEqual({ entries: 1, interrupted: false });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an operation with no progress past the bound is disposed with its reason", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const gate = yield* preparationGate();
      const failedRecently = yield* decodeRequest({
        ...request,
        requestId: "4c6f1d2e-8a3b-4f5c-9e7d-1b2a3c4d5e6f",
      });
      const acceptedAt = Date.parse("2026-09-29T19:37:48.000Z");
      yield* TestClock.setTime(acceptedAt);
      yield* inService(
        file,
        gate.ports,
        Effect.gen(function* () {
          const store = yield* ProvisionOperationStore;
          yield* store.advance(yield* store.accept(request), {
            kind: "preparing",
            allocation,
            lastError: null,
          });
        }),
      );
      yield* TestClock.setTime(acceptedAt + 40 * 60_000);
      yield* inService(
        file,
        gate.ports,
        Effect.gen(function* () {
          const store = yield* ProvisionOperationStore;
          yield* store.advance(yield* store.accept(failedRecently), {
            kind: "preparing",
            allocation,
            lastError: "Install failed",
          });
        }),
      );
      yield* TestClock.setTime(acceptedAt + 46 * 60_000);
      const [abandoned, recent] = yield* inService(
        file,
        gate.ports,
        Effect.gen(function* () {
          yield* (yield* Provisioning).reconcile;
          const store = yield* ProvisionOperationStore;
          return [
            (yield* store.get(request.requestId)).state,
            (yield* store.get(failedRecently.requestId)).state,
          ] as const;
        }),
      );
      expect(abandoned).toEqual({
        kind: "disposed",
        reason: "Setup made no progress for 45 minutes, so its machine was disposed.",
      });
      expect(recent).toEqual({ kind: "preparing", allocation, lastError: "Install failed" });
      expect(
        gate.disposed.map((resource) => resource.provider === "e2b" && resource.sandboxId).sort(),
      ).toEqual([child.sandboxId, parent.sandboxId].sort());
      expect(gate.observed()).toEqual({ entries: 0, interrupted: false });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cancel stops an in-flight preparation and disposes its machine", () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      const gate = yield* preparationGate();
      yield* inService(
        file,
        gate.ports,
        Effect.gen(function* () {
          const caller = yield* Effect.forkChild(ensure());
          yield* Deferred.await(gate.entered);
          const service = yield* Provisioning;
          expect((yield* service.cancel(request.requestId)).state).toEqual({ kind: "disposed" });
          expect(gate.observed()).toEqual({ entries: 1, interrupted: true });
          expect((yield* Fiber.join(caller)).state).toEqual({ kind: "disposed" });
          expect((yield* ensure()).state).toEqual({ kind: "disposed" });
        }),
      );
      expect(
        gate.disposed
          .slice(1)
          .map((resource) => resource.provider === "e2b" && resource.sandboxId)
          .sort(),
      ).toEqual([child.sandboxId, parent.sandboxId].sort());
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
