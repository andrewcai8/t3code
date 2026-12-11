import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  OrchestrationV2TurnItemJson,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as TurnBlobStore from "./TurnBlobStore.ts";

const policy: TurnBlobStore.TurnBlobPolicy = {
  ...TurnBlobStore.defaultTurnBlobPolicy,
  thresholdBytes: 1_024,
  previewChars: 64,
};
const heavy = (label: string) => `${label}:${"é".repeat(2_000)}`;
const roundTrip = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const encode = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

const base = (id: string) => {
  const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread:blobs"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: id,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
};

const heavyItems: ReadonlyArray<OrchestrationV2TurnItem> = [
  { ...base("command"), type: "command_execution", input: "ls -R", output: heavy("output") },
  {
    ...base("file-change"),
    type: "file_change",
    fileName: "src/index.ts",
    diffStr: heavy("diff"),
    oldStr: heavy("old"),
    newStr: heavy("new"),
  },
  {
    ...base("tool"),
    type: "dynamic_tool",
    toolName: "search",
    input: { query: heavy("query"), limit: 3 },
    output: { hits: [heavy("hit")] },
  },
  {
    ...base("subagent"),
    type: "subagent",
    subagentId: NodeId.make("node:subagent"),
    origin: "provider_native",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    prompt: heavy("prompt"),
    result: heavy("result"),
  },
];

const withStore = <A, E>(
  use: (
    store: TurnBlobStore.TurnBlobStoreShape,
    directory: string,
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "turn-blobs-" });
    const store = yield* TurnBlobStore.TurnBlobStore.pipe(
      Effect.provide(TurnBlobStore.layerAt(directory, policy)),
    );
    return yield* use(store, directory);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const blobFiles = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(directory, { recursive: true });
    return entries.filter((entry) => entry.endsWith(".blob")).toSorted();
  });

it.effect("keeps bodies at or under the threshold in the item", () =>
  withStore((store) =>
    Effect.sync(() => {
      const item: OrchestrationV2TurnItem = {
        ...base("small"),
        type: "command_execution",
        input: "pwd",
        output: "x".repeat(policy.thresholdBytes),
      };
      const offloaded = store.offload(item, false);
      assert.strictEqual(offloaded.item, item);
      assert.isNull(offloaded.refsJson);
      assert.deepEqual(offloaded.blobs, []);
    }),
  ),
);

it.effect("moves every heavy body out and reads each item type back whole", () =>
  withStore((store) =>
    Effect.gen(function* () {
      for (const item of heavyItems) {
        const offloaded = store.offload(item, false);
        assert.isNotNull(offloaded.refsJson);
        const stored = encode(offloaded.item);
        assert.isBelow(stored.length, 2_048, `${item.type} payload stays small`);
        const compact = roundTrip(stored);
        assert.strictEqual(compact.id, item.id);
        assert.strictEqual(compact.type, item.type);
        assert.strictEqual(compact.status, item.status);
        yield* store.write(offloaded.blobs);
        assert.deepEqual(yield* store.hydrate(compact, offloaded.refsJson!), item);
      }
    }),
  ),
);

it.effect("leaves a dynamic tool's output in the item when told to", () =>
  withStore((store) =>
    Effect.sync(() => {
      const tool = heavyItems.find((item) => item.type === "dynamic_tool")!;
      const offloaded = store.offload(tool, true);
      assert.deepEqual(Object.keys(JSON.parse(offloaded.refsJson!)), ["input"]);
      assert.deepEqual(
        (offloaded.item as typeof tool & { readonly output: unknown }).output,
        (tool as typeof tool & { readonly output: unknown }).output,
      );
    }),
  ),
);

it.effect("stores one file per distinct body, rewrites a torn file, and keeps an intact one", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const output = heavy("shared");
      const first = store.offload(
        { ...base("first"), type: "command_execution", input: "a", output },
        false,
      );
      const second = store.offload(
        { ...base("second"), type: "command_execution", input: "b", output },
        false,
      );
      assert.deepEqual(second.blobs, first.blobs);
      yield* store.write(first.blobs);
      yield* store.write(second.blobs);
      const files = yield* blobFiles(directory);
      assert.strictEqual(files.length, 1);

      const path = (yield* Path.Path).join(directory, files[0]!);
      const before = yield* fs.stat(path);
      yield* store.write(first.blobs);
      assert.deepEqual((yield* fs.stat(path)).mtime, before.mtime);

      yield* fs.writeFileString(path, output.slice(0, 10));
      yield* store.write(first.blobs);
      assert.strictEqual(yield* fs.readFileString(path), output);
      assert.deepEqual(yield* blobFiles(directory), files);
    }),
  ),
);

it.effect("reads a missing or torn blob back as its preview with an expiry notice", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const [command, , tool] = heavyItems;
      const commandStored = store.offload(command!, false);
      const toolStored = store.offload(tool!, false);
      yield* store.write(toolStored.blobs);
      const path = yield* Path.Path;
      for (const torn of yield* blobFiles(directory)) {
        yield* fs.writeFileString(path.join(directory, torn), "{");
      }

      const expiredCommand = yield* store.hydrate(
        roundTrip(encode(commandStored.item)),
        commandStored.refsJson!,
      );
      assert.strictEqual(expiredCommand.type, "command_execution");
      if (expiredCommand.type !== "command_execution") return;
      assert.strictEqual(
        expiredCommand.output,
        `${heavy("output").slice(0, policy.previewChars)}\n\n[Output expired after 7 days (${Buffer.byteLength(heavy("output"))} bytes)]`,
      );

      const expiredTool = yield* store.hydrate(
        roundTrip(encode(toolStored.item)),
        toolStored.refsJson!,
      );
      assert.strictEqual(expiredTool.type, "dynamic_tool");
      if (expiredTool.type !== "dynamic_tool") return;
      for (const value of [expiredTool.input, expiredTool.output]) {
        assert.include(value as object, { expired: true });
        assert.match((value as { readonly message: string }).message, /^Output expired after 7/);
      }
      assert.deepEqual(roundTrip(encode(expiredTool)), expiredTool);
    }),
  ),
);

it.effect("deleting a blob twice succeeds", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const offloaded = store.offload(heavyItems[0]!, false);
      yield* store.write(offloaded.blobs);
      const keys = offloaded.blobs.map((blob) => blob.blobKey);
      yield* store.remove(keys);
      yield* store.remove(keys);
      assert.deepEqual(yield* blobFiles(directory), []);
    }),
  ),
);
