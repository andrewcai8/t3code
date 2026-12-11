// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TurnBlobPolicy {
  /** A payload field larger than this, in UTF-8 bytes, moves to a blob file. */
  readonly thresholdBytes: number;
  readonly ttlMs: number;
  /** The head of an offloaded field that stays in payload_json. */
  readonly previewChars: number;
}

export const defaultTurnBlobPolicy: TurnBlobPolicy = {
  thresholdBytes: 8_192,
  ttlMs: 7 * DAY_MS,
  previewChars: 1_024,
};

// Only bodies move; the envelope stays so json_extract queries and indexes keep working.
const OFFLOADABLE_FIELDS: {
  readonly [Type in OrchestrationV2TurnItem["type"]]?: ReadonlyArray<
    keyof Extract<OrchestrationV2TurnItem, { readonly type: Type }>
  >;
} = {
  command_execution: ["output"],
  file_change: ["diffStr", "oldStr", "newStr"],
  dynamic_tool: ["input", "output"],
  subagent: ["prompt", "result"],
};

export const TurnBlobRef = Schema.Struct({
  blobKey: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  byteSize: NonNegativeInt,
  kind: Schema.Literals(["string", "json"]),
});
export type TurnBlobRef = typeof TurnBlobRef.Type;
export const TurnBlobRefs = Schema.Record(Schema.String, TurnBlobRef);
export type TurnBlobRefs = typeof TurnBlobRefs.Type;
const decodeTurnBlobRefs = Schema.decodeUnknownEffect(Schema.fromJsonString(TurnBlobRefs));

export interface TurnBlob {
  readonly blobKey: string;
  readonly content: string;
}

export interface OffloadedTurnItem {
  /** The item as payload_json stores it: each offloaded field holds its preview. */
  readonly item: OrchestrationV2TurnItem;
  /** The `TurnBlobRefs` the row stores in blob_refs_json, or null when nothing moved. */
  readonly refsJson: string | null;
  readonly blobs: ReadonlyArray<TurnBlob>;
}

function previewOf(content: string, previewChars: number): string {
  const lastCode = content.charCodeAt(previewChars - 1);
  // Never end on half a surrogate pair.
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? previewChars - 1 : previewChars;
  return content.slice(0, end);
}

/**
 * Moves each heavy body over the threshold out of the item. Pure and deterministic, so the same
 * item always yields the same stored payload. `keepOutputInline` keeps a dynamic tool's output
 * in payload_json when SQL reads it there (attachment ids, inline work cards).
 */
function offloadTurnItem(
  item: OrchestrationV2TurnItem,
  policy: TurnBlobPolicy,
  keepOutputInline = false,
): OffloadedTurnItem {
  const fields = OFFLOADABLE_FIELDS[item.type];
  if (fields === undefined) return { item, refsJson: null, blobs: [] };
  const compact: Record<string, unknown> = { ...item };
  const refs: Record<string, TurnBlobRef> = {};
  const blobs: Array<TurnBlob> = [];
  for (const field of fields) {
    if (keepOutputInline && field === "output") continue;
    const value = compact[field];
    if (value === undefined || value === null) continue;
    const kind = typeof value === "string" ? "string" : "json";
    const content = typeof value === "string" ? value : JSON.stringify(value);
    const byteSize = Buffer.byteLength(content, "utf8");
    if (byteSize <= policy.thresholdBytes) continue;
    const blobKey = NodeCrypto.createHash("sha256").update(content).digest("hex");
    compact[field] = previewOf(content, policy.previewChars);
    refs[field] = { blobKey, byteSize, kind };
    blobs.push({ blobKey, content });
  }
  return blobs.length === 0
    ? { item, refsJson: null, blobs }
    : { item: compact as OrchestrationV2TurnItem, refsJson: JSON.stringify(refs), blobs };
}

function expiredValue(ref: TurnBlobRef, preview: string, policy: TurnBlobPolicy): unknown {
  const message = `Output expired after ${Math.round(policy.ttlMs / DAY_MS)} days (${ref.byteSize} bytes)`;
  if (ref.kind === "json") return { expired: true, message, byteSize: ref.byteSize, preview };
  return preview.length === 0 ? `[${message}]` : `${preview}\n\n[${message}]`;
}

/**
 * Restores offloaded fields from blob contents. A missing, truncated, or unreadable blob becomes
 * a placeholder built from the stored preview, so reads never fail on an expired body.
 */
function hydrateTurnItem(
  item: OrchestrationV2TurnItem,
  refs: TurnBlobRefs,
  contents: ReadonlyMap<string, string>,
  policy: TurnBlobPolicy,
): OrchestrationV2TurnItem {
  const hydrated: Record<string, unknown> = { ...item };
  for (const [field, ref] of Object.entries(refs)) {
    const stored = hydrated[field];
    const preview = typeof stored === "string" ? stored : "";
    const content = contents.get(ref.blobKey);
    hydrated[field] =
      content === undefined || Buffer.byteLength(content, "utf8") !== ref.byteSize
        ? expiredValue(ref, preview, policy)
        : ref.kind === "string"
          ? content
          : parseJsonOr(content, () => expiredValue(ref, preview, policy));
  }
  return hydrated as OrchestrationV2TurnItem;
}

function parseJsonOr(content: string, fallback: () => unknown): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return fallback();
  }
}

export class TurnBlobStoreError extends Schema.TaggedError<TurnBlobStoreError>()(
  "TurnBlobStoreError",
  {
    operation: Schema.String,
    blobKey: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface TurnBlobStoreShape {
  /** Undefined when blob files are off; maintenance then has nothing to sweep. */
  readonly policy: TurnBlobPolicy | undefined;
  readonly offload: (item: OrchestrationV2TurnItem, keepOutputInline: boolean) => OffloadedTurnItem;
  /** Writes each blob through a temporary file and a rename; an intact file is left alone. */
  readonly write: (blobs: ReadonlyArray<TurnBlob>) => Effect.Effect<void, TurnBlobStoreError>;
  readonly hydrate: (
    item: OrchestrationV2TurnItem,
    refsJson: string,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnBlobStoreError>;
  readonly remove: (blobKeys: ReadonlyArray<string>) => Effect.Effect<void, TurnBlobStoreError>;
}

/**
 * Defaults to keeping every body in SQLite, which in-memory test databases rely on. The server
 * provides `layer` beside its database, so every projection reader and writer shares one store.
 */
export class TurnBlobStore extends Context.Reference<TurnBlobStoreShape>(
  "t3/orchestration-v2/TurnBlobStore",
  {
    defaultValue: () => ({
      policy: undefined,
      offload: (item) => ({ item, refsJson: null, blobs: [] }),
      write: () => Effect.void,
      hydrate: (item) =>
        Effect.die(new Error(`Turn item ${item.id} has blob fields, but no TurnBlobStore is set.`)),
      remove: () => Effect.void,
    }),
  },
) {}

const make = Effect.fn("TurnBlobStore.make")(function* (
  directory: string,
  overrides: Partial<TurnBlobPolicy>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ttlDays = yield* Config.Number("T3CODE_TURN_BLOB_TTL_DAYS").pipe(
    Config.withDefault(defaultTurnBlobPolicy.ttlMs / DAY_MS),
  );
  const policy: TurnBlobPolicy = {
    thresholdBytes: yield* Config.Int("T3CODE_TURN_BLOB_THRESHOLD_BYTES").pipe(
      Config.withDefault(defaultTurnBlobPolicy.thresholdBytes),
    ),
    ttlMs: ttlDays * DAY_MS,
    previewChars: defaultTurnBlobPolicy.previewChars,
    ...overrides,
  };
  const blobPath = (blobKey: string) =>
    path.join(directory, blobKey.slice(0, 2), `${blobKey}.blob`);
  const failWith = (operation: string, blobKey: string) => (cause: unknown) =>
    new TurnBlobStoreError({ operation, blobKey, cause });

  const writeOne = Effect.fnUntraced(function* (blob: TurnBlob) {
    const target = blobPath(blob.blobKey);
    const existing = yield* fs.stat(target).pipe(Effect.option);
    if (
      existing._tag === "Some" &&
      Number(existing.value.size) === Buffer.byteLength(blob.content, "utf8")
    ) {
      return;
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    const temporary = `${target}.tmp.${process.pid}.${NodeCrypto.randomUUID()}`;
    yield* fs.writeFileString(temporary, blob.content);
    yield* fs
      .rename(temporary, target)
      .pipe(Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore)));
  });

  const read = (blobKey: string) =>
    fs.readFileString(blobPath(blobKey)).pipe(
      Effect.map((content): readonly [string, string] | undefined => [blobKey, content]),
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.logWarning("Turn blob unreadable", { blobKey, cause: error }).pipe(
              Effect.as(undefined),
            ),
      ),
    );

  return TurnBlobStore.of({
    policy,
    offload: (item, keepOutputInline) => offloadTurnItem(item, policy, keepOutputInline),
    write: Effect.fn("TurnBlobStore.write")(function* (blobs) {
      for (const blob of blobs) {
        yield* writeOne(blob).pipe(Effect.mapError(failWith("write", blob.blobKey)));
      }
    }),
    hydrate: Effect.fn("TurnBlobStore.hydrate")(function* (item, refsJson) {
      const refs = yield* decodeTurnBlobRefs(refsJson).pipe(
        Effect.mapError((cause) => new TurnBlobStoreError({ operation: "decode refs", cause })),
      );
      const keys = new Set(Object.values(refs).map((ref) => ref.blobKey));
      const contents = yield* Effect.forEach(keys, read, { concurrency: 8 });
      return hydrateTurnItem(
        item,
        refs,
        new Map(contents.filter((entry) => entry !== undefined)),
        policy,
      );
    }),
    remove: Effect.fn("TurnBlobStore.remove")(function* (blobKeys) {
      for (const blobKey of blobKeys) {
        yield* fs.remove(blobPath(blobKey)).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.void,
          ),
          Effect.mapError(failWith("remove", blobKey)),
        );
      }
    }),
  });
});

export const layerAt = (directory: string, overrides: Partial<TurnBlobPolicy> = {}) =>
  Layer.effect(TurnBlobStore, make(directory, overrides));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const path = yield* Path.Path;
    return layerAt(path.join(config.stateDir, "turn-blobs"));
  }),
);

/**
 * Points the reference rows of one item at its current blobs, and releases blobs it no longer
 * uses. Call inside the write transaction that stores the item's payload.
 */
export const recordTurnItemBlobs = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  store: TurnBlobStoreShape,
  input: {
    readonly turnItemId: string;
    readonly threadId: string;
    readonly updatedAt: string;
    readonly refsJson: string | null;
  },
) {
  const kept = input.refsJson ?? "{}";
  const stale = yield* sql<{ readonly blob_key: string }>`
    DELETE FROM orchestration_v2_turn_item_blobs
    WHERE turn_item_id = ${input.turnItemId}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(${kept}) AS kept
        WHERE kept.key = field_name AND json_extract(kept.value, '$.blobKey') = blob_key
      )
    RETURNING blob_key
  `;
  if (input.refsJson !== null) {
    yield* sql`
      INSERT INTO orchestration_v2_turn_item_blobs (
        turn_item_id, thread_id, field_name, blob_key, byte_size, updated_at
      )
      SELECT
        ${input.turnItemId}, ${input.threadId}, kept.key,
        json_extract(kept.value, '$.blobKey'), json_extract(kept.value, '$.byteSize'),
        ${input.updatedAt}
      FROM json_each(${input.refsJson}) AS kept
      WHERE true
      ON CONFLICT(turn_item_id, field_name) DO UPDATE SET
        thread_id = excluded.thread_id,
        blob_key = excluded.blob_key,
        byte_size = excluded.byte_size,
        updated_at = excluded.updated_at
    `;
  }
  yield* releaseTurnBlobs(
    sql,
    store,
    stale.map((row) => row.blob_key),
  );
});

/**
 * Deletes the files of blobs no reference row names any more. Call while holding the write lock,
 * so no writer can reference a blob between this check and the unlink.
 */
export const releaseTurnBlobs = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  store: TurnBlobStoreShape,
  blobKeys: ReadonlyArray<string>,
) {
  if (blobKeys.length === 0) return;
  const referenced = yield* sql<{ readonly blob_key: string }>`
    SELECT DISTINCT blob_key FROM orchestration_v2_turn_item_blobs
    WHERE blob_key IN ${sql.in(blobKeys)}
  `;
  const stillReferenced = new Set(referenced.map((row) => row.blob_key));
  yield* store.remove([...new Set(blobKeys)].filter((blobKey) => !stillReferenced.has(blobKey)));
});
