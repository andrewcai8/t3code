// @effect-diagnostics nodeBuiltinImport:off - Btrfs and cp run without a ChildProcessSpawner, which worktree removal's callers do not provide.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

export class CheckoutCloneError extends Schema.TaggedError<CheckoutCloneError>()(
  "CheckoutCloneError",
  {
    source: Schema.String,
    destination: Schema.String,
    errno: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not clone ${this.source} to ${this.destination}${this.errno === undefined ? "" : ` (errno ${this.errno})`}.`;
  }
}

/** How one volume copies files and folders copy-on-write. */
export interface VolumeCloner {
  /**
   * Copies a file or a whole folder in one call, sharing data blocks until either copy changes.
   * The destination must not exist.
   */
  readonly clone: (source: string, destination: string) => Effect.Effect<void, CheckoutCloneError>;
  /** True when `clone` copies a folder from `makeDirectory` at once, however much it holds. */
  readonly snapshots: boolean;
  /** Makes an empty folder; a Btrfs subvolume where the volume `snapshots`. */
  readonly makeDirectory: (target: string) => Effect.Effect<void, PlatformError.PlatformError>;
  /** Deletes a folder and everything in it, each Btrfs subvolume at once. */
  readonly removeDirectory: (target: string) => Effect.Effect<void, PlatformError.PlatformError>;
}

/**
 * The cloner for the volume holding `directory`, or undefined where that volume cannot clone.
 * Undefined itself where the platform has no way to clone.
 */
export const CheckoutCloner = Context.Reference<
  ((directory: string) => Effect.Effect<VolumeCloner | undefined>) | undefined
>("t3/vcs/CheckoutCloner", { defaultValue: () => undefined });

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** macOS `clonefile(2)`, which clones a folder hierarchy in the kernel. */
const makeClonefile = Effect.gen(function* () {
  const loadClonefile = yield* Effect.cached(
    Effect.try({
      try: () => {
        const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        open({ library: "t3-libsystem", path: "/usr/lib/libSystem.B.dylib" });
        return (source: string, destination: string) =>
          load({
            library: "t3-libsystem",
            funcName: "clonefile",
            retType: DataType.I32,
            paramsType: [DataType.String, DataType.String, DataType.I32],
            // CLONE_NOFOLLOW: clone a symlink itself rather than its target.
            paramsValue: [source, destination, 0x0001],
            errno: true,
            // A large folder takes hundreds of milliseconds; keep it off the event loop.
            runInNewThread: true,
          });
      },
      catch: (cause) =>
        new CheckoutCloneError({ source: "ffi-rs", destination: "clonefile", cause }),
    }),
  );
  return Effect.fn("CheckoutCloner.clonefile")(function* (source: string, destination: string) {
    const clonefile = yield* loadClonefile.pipe(
      Effect.mapError(
        (error) => new CheckoutCloneError({ source, destination, cause: error.cause }),
      ),
    );
    const result = yield* Effect.tryPromise({
      try: () => clonefile(source, destination),
      catch: (cause) => new CheckoutCloneError({ source, destination, cause }),
    });
    // ffi-rs types the errno form as a union with the plain return value.
    if (typeof result === "number" || result.value !== 0) {
      return yield* new CheckoutCloneError({
        source,
        destination,
        ...(typeof result === "number" ? {} : { errno: result.errnoCode }),
      });
    }
  });
});

/** True when the command exits with 0. Interrupting it kills the command. */
const run = (env: NodeJS.ProcessEnv, command: string, args: ReadonlyArray<string>) =>
  Effect.callback<boolean>((resume) => {
    const child = NodeChildProcess.spawn(command, args, { env, stdio: "ignore" });
    child.once("error", () => resume(Effect.succeed(false)));
    child.once("exit", (code) => resume(Effect.succeed(code === 0)));
    return Effect.sync(() => void child.kill());
  });

// The root folder of every Btrfs subvolume has inode 256 (BTRFS_FIRST_FREE_OBJECTID).
const isSubvolume = (info: FileSystem.File.Info) =>
  info.type === "Directory" && Option.getOrUndefined(info.ino) === 256n;

/** Deletes a Btrfs subvolume at once. False when `target` is not one or the delete failed. */
export const removeSubvolume = Effect.fn("CheckoutCloner.removeSubvolume")(function* (
  target: string,
) {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.lstat(target).pipe(Effect.option);
  if (Option.isNone(info) || !isSubvolume(info.value)) return false;
  return yield* run(yield* HostProcess.Environment, "btrfs", ["subvolume", "delete", target]);
});

/**
 * Linux has no one call that clones a folder everywhere, so each volume is probed once: Btrfs
 * snapshots where this user can also delete subvolumes, else reflinks, as on XFS, else nothing.
 */
const makeLinux = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;

  const cloneWith =
    (command: string, args: ReadonlyArray<string>) => (source: string, destination: string) =>
      run(env, command, [...args, source, destination]).pipe(
        Effect.flatMap((ok) =>
          ok ? Effect.void : new CheckoutCloneError({ source, destination }),
        ),
      );
  // `--reflink=always` fails rather than falling back to copying the data.
  const reflink = cloneWith("cp", ["-a", "--reflink=always", "--no-target-directory"]);
  const snapshot = cloneWith("btrfs", ["subvolume", "snapshot"]);
  const reflinkVolume: VolumeCloner = {
    clone: reflink,
    snapshots: false,
    makeDirectory: (target) => fileSystem.makeDirectory(target),
    removeDirectory: (target) => fileSystem.remove(target, { recursive: true }),
  };

  // Walks only folders that are not subvolumes, which in the cache hold a few small files each.
  const removeTree = Effect.fn("CheckoutCloner.removeTree")(function* (
    target: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const info = yield* fileSystem.lstat(target);
    if (info.type !== "Directory") return yield* fileSystem.remove(target);
    if (isSubvolume(info)) {
      if (yield* run(env, "btrfs", ["subvolume", "delete", target])) return;
      return yield* fileSystem.remove(target, { recursive: true });
    }
    for (const name of yield* fileSystem.readDirectory(target)) {
      yield* removeTree(path.join(target, name));
    }
    yield* fileSystem.remove(target, { recursive: true });
  });
  const btrfsVolume: VolumeCloner = {
    // A folder that is not a subvolume, such as one from before the volume allowed deletes,
    // still clones file by file.
    clone: (source, destination) =>
      fileSystem.lstat(source).pipe(
        Effect.map(isSubvolume),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((subvolume) => (subvolume ? snapshot : reflink)(source, destination)),
      ),
    snapshots: true,
    makeDirectory: (target) =>
      run(env, "btrfs", ["subvolume", "create", target]).pipe(
        Effect.flatMap((ok) =>
          ok
            ? Effect.void
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "CheckoutCloner",
                  method: "makeDirectory",
                  description: "btrfs subvolume create failed",
                  pathOrDescriptor: target,
                }),
              ),
        ),
      ),
    removeDirectory: removeTree,
  };

  const probe = Effect.fn("CheckoutCloner.probe")(function* (directory: string) {
    const root = yield* fileSystem.makeTempDirectory({ directory, prefix: ".t3-clone-probe-" });
    return yield* Effect.gen(function* () {
      const [subvolume, snapshot] = [path.join(root, "subvolume"), path.join(root, "snapshot")];
      if (
        (yield* run(env, "btrfs", ["subvolume", "create", subvolume])) &&
        (yield* run(env, "btrfs", ["subvolume", "snapshot", subvolume, snapshot])) &&
        (yield* run(env, "btrfs", ["subvolume", "delete", subvolume, snapshot]))
      ) {
        return btrfsVolume;
      }
      const file = path.join(root, "file");
      yield* fileSystem.writeFileString(file, "t3");
      return (yield* run(env, "cp", ["--reflink=always", file, path.join(root, "copy")]))
        ? reflinkVolume
        : undefined;
    }).pipe(Effect.ensuring(fileSystem.remove(root, { recursive: true }).pipe(Effect.ignore)));
  });

  // Keyed by device: one answer per volume, and a failed probe is tried again next time.
  const volumes = new Map<bigint, VolumeCloner | undefined>();
  return (directory: string) =>
    Effect.gen(function* () {
      const { dev } = yield* fileSystem.stat(directory);
      if (volumes.has(dev)) return volumes.get(dev);
      const volume = yield* probe(directory);
      volumes.set(dev, volume);
      return volume;
    }).pipe(Effect.orElseSucceed(() => undefined));
});

export const layer = Layer.effect(
  CheckoutCloner,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "linux") return yield* makeLinux;
    if (platform !== "darwin") return undefined;
    const fileSystem = yield* FileSystem.FileSystem;
    const volume: VolumeCloner = {
      clone: yield* makeClonefile,
      snapshots: false,
      makeDirectory: (target) => fileSystem.makeDirectory(target),
      removeDirectory: (target) => fileSystem.remove(target, { recursive: true }),
    };
    return () => Effect.succeed(volume);
  }),
);
