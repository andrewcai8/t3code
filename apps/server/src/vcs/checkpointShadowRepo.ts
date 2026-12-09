import { VcsCheckpointStorageError } from "@t3tools/contracts";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import type * as VcsDriver from "./VcsDriver.ts";

export interface CheckpointShadowRepo {
  readonly repoDir: string;
  readonly objectsDir: string;
  readonly commonObjectsDir: string;
}

const OBJECT_LIST_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
// Git answers for the empty tree even when no repository stores it, so presence checks miss it.
const EMPTY_TREES = new Set([
  "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
]);

export const shadowRepoFor = Effect.fnUntraced(function* (
  digest: Digest.Digest["Service"],
  path: Path.Path,
  reposDir: string,
  realCommonDir: string,
) {
  const name = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(realCommonDir));
  const repoDir = path.join(reposDir, `${name.slice(0, 16)}.git`);
  return {
    repoDir,
    objectsDir: path.join(repoDir, "objects"),
    commonObjectsDir: path.join(realCommonDir, "objects"),
  };
});

/** `safe.bareRepository=explicit` opens a bare repository only when it is named. */
export const gitDirArgs = (repoDir: string) => [`--git-dir=${repoDir}`];

/** Git splits the variable on the path-list separator, so every entry is quoted. */
export const alternateObjectDirectories = (
  directories: ReadonlyArray<string>,
  platform: NodeJS.Platform,
) =>
  directories
    .map((directory) => {
      const quoted = quoteGitPatchPath(directory);
      return quoted.startsWith('"') ? quoted : `"${quoted}"`;
    })
    .join(platform === "win32" ? ";" : ":");

/** Writes into the shadow repository while reading the source repository's objects. */
export const sourceObjectsEnv = (
  repo: CheckpointShadowRepo,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => ({
  GIT_OBJECT_DIRECTORY: repo.objectsDir,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectories([repo.commonObjectsDir], platform),
});

export const make = (options: {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly durableWrite: ReadonlyArray<string>;
}) => {
  const { execute, fileSystem, path, platform, durableWrite } = options;
  const ready = new Set<string>();
  const locks = new Map<string, Semaphore.Semaphore>();

  const renameUnlessPresent = (from: string, to: string) =>
    fileSystem
      .rename(from, to)
      .pipe(
        Effect.catch((cause) =>
          Effect.flatMap(fileSystem.exists(path.join(to, "HEAD")), (exists) =>
            exists ? Effect.void : Effect.fail(cause),
          ),
        ),
      );

  const createAtomically = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    objectFormat: string | undefined,
    operation: string,
  ) {
    const reposDir = path.dirname(repo.repoDir);
    yield* fileSystem.makeDirectory(reposDir, { recursive: true });
    const staging = yield* fileSystem.makeTempDirectory({ directory: reposDir, prefix: ".init-" });
    yield* Effect.gen(function* () {
      yield* execute({
        operation,
        cwd: staging,
        args: [
          "init",
          "--bare",
          "--quiet",
          "--template=",
          ...(objectFormat === undefined ? [] : [`--object-format=${objectFormat}`]),
        ],
      });
      yield* renameUnlessPresent(staging, repo.repoDir);
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  const initialize = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    cwd: string,
    operation: string,
  ) {
    if (yield* fileSystem.exists(path.join(repo.repoDir, "HEAD"))) {
      // Shadows used to borrow the source's objects, which the source's own `git gc` can prune.
      yield* fileSystem.remove(path.join(repo.objectsDir, "info", "alternates"), { force: true });
      return;
    }
    const format = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--show-object-format"],
      allowNonZeroExit: true,
    });
    // An older Git echoes the unknown option and only writes SHA-1.
    const objectFormat =
      format.exitCode === 0 ? /^(sha1|sha256)$/.exec(format.stdout.trim())?.[1] : undefined;
    yield* createAtomically(repo, objectFormat, operation);
  });

  const ensure = (repo: CheckpointShadowRepo, cwd: string, operation: string) =>
    Effect.suspend(() => {
      if (ready.has(repo.repoDir)) return Effect.void;
      let lock = locks.get(repo.repoDir);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(repo.repoDir, lock);
      }
      return lock.withPermits(1)(
        Effect.suspend(() =>
          ready.has(repo.repoDir)
            ? Effect.void
            : initialize(repo, cwd, operation).pipe(
                Effect.tap(() => Effect.sync(() => ready.add(repo.repoDir))),
              ),
        ),
      );
    }).pipe(
      Effect.mapError(
        (cause) => new VcsCheckpointStorageError({ operation, cwd, stage: "isolate", cause }),
      ),
    );

  // Git's own writers of `shallow`, such as `git gc` in the shadow, take the same lock.
  const addShallow = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    commits: ReadonlyArray<string>,
  ) {
    const shallow = path.join(repo.repoDir, "shallow");
    const lock = `${shallow}.lock`;
    const readShallow = fileSystem.readFileString(shallow).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
      Effect.map((text) => new Set(text.split("\n").filter((line) => line !== ""))),
    );
    const current = yield* readShallow;
    if (commits.every((commit) => current.has(commit))) return;
    let locked = false;
    yield* Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(lock, { flag: "wx" }).pipe(
            Effect.retry({
              while: (cause) => cause.reason._tag === "AlreadyExists",
              times: 50,
              schedule: Schedule.spaced("20 millis"),
            }),
          );
          locked = true;
          const merged = yield* readShallow;
          for (const commit of commits) merged.add(commit);
          yield* file.writeAll(
            new TextEncoder().encode(
              [...merged]
                .toSorted()
                .map((commit) => `${commit}\n`)
                .join(""),
            ),
          );
          yield* file.sync;
        }),
      );
      yield* fileSystem.rename(lock, shallow);
      locked = false;
    }).pipe(
      Effect.onError(() =>
        locked ? fileSystem.remove(lock, { force: true }).pipe(Effect.ignore) : Effect.void,
      ),
    );
  });

  /**
   * Copies everything a checkpoint commit needs to be read on its own into the shadow: the commit,
   * its parents, and their trees. A parent whose own parents stay behind becomes a shallow
   * boundary, so `git gc` and `git fsck` in the shadow stop there.
   */
  const materialize = Effect.fnUntraced(
    function* (repo: CheckpointShadowRepo, commit: string, operation: string) {
      const borrowing = sourceObjectsEnv(repo, platform);
      const run = (
        args: ReadonlyArray<string>,
        input: Omit<Parameters<typeof execute>[0], "operation" | "cwd" | "args"> = {},
      ) =>
        execute({
          operation,
          cwd: repo.repoDir,
          args: [...gitDirArgs(repo.repoDir), ...args],
          ...input,
        });
      const lineage = (yield* run(
        ["rev-list", "--no-walk=unsorted", "--format=%H %P", commit, `${commit}^@`],
        { env: borrowing },
      )).stdout
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("commit "))
        .map((line) => line.split(" ").filter((oid) => oid !== ""));
      const parentsOf = new Map(lineage.map(([oid = "", ...parents]) => [oid, parents]));
      const parents = lineage[0]?.slice(1) ?? [];
      const grandparents = new Set(parents.flatMap((parent) => parentsOf.get(parent) ?? []));

      const newest = yield* run(
        ["for-each-ref", "--count=1", "--sort=-committerdate", "--format=%(tree)", "refs/t3/"],
        { allowNonZeroExit: true },
      );
      let base: string | undefined =
        newest.exitCode === 0 && newest.stdout.trim() !== "" ? newest.stdout.trim() : undefined;
      while (true) {
        const listed = yield* run(
          [
            "rev-list",
            "--objects",
            `${commit}^{tree}`,
            ...parents.map((parent) => `${parent}^{tree}`),
            ...(base === undefined ? [] : [`^${base}`]),
          ],
          {
            env: borrowing,
            allowNonZeroExit: base !== undefined,
            maxOutputBytes: OBJECT_LIST_MAX_OUTPUT_BYTES,
            outputMode: "error",
          },
        );
        if (listed.exitCode !== 0) {
          base = undefined;
          continue;
        }
        const candidates = new Set([commit, ...parents]);
        for (const line of listed.stdout.split("\n")) {
          if (line !== "") candidates.add(line.split(" ", 1)[0]!);
        }
        // Without alternates, so only objects the shadow holds itself count as present.
        const checked = yield* run(["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
          stdin: `${[...candidates, ...grandparents, ...(base === undefined ? [] : [base])].join("\n")}\n`,
          maxOutputBytes: OBJECT_LIST_MAX_OUTPUT_BYTES,
          outputMode: "error",
        });
        const missing = new Set(
          checked.stdout
            .split("\n")
            .filter((line) => line.endsWith(" missing"))
            .map((line) => line.slice(0, -" missing".length)),
        );
        // Objects under a base the shadow does not hold itself may be missing too.
        if (base !== undefined && missing.has(base)) {
          base = undefined;
          continue;
        }
        if ([...candidates, base].some((oid) => oid !== undefined && EMPTY_TREES.has(oid))) {
          yield* run([...durableWrite, "hash-object", "-w", "-t", "tree", "--stdin"], {
            stdin: "",
          });
        }
        const copied = [...candidates].filter((oid) => missing.has(oid));
        if (copied.length > 0) {
          yield* run(
            [
              ...durableWrite,
              "-c",
              "pack.compression=1",
              "pack-objects",
              "--window=0",
              "--depth=0",
              "-q",
              path.join(repo.objectsDir, "pack", "pack"),
            ],
            { env: borrowing, stdin: `${copied.join("\n")}\n` },
          );
        }
        const boundary = parents.filter((parent) =>
          (parentsOf.get(parent) ?? []).some(
            (grandparent) => missing.has(grandparent) && !candidates.has(grandparent),
          ),
        );
        if (boundary.length > 0) yield* addShallow(repo, boundary);
        return;
      }
    },
    (effect, repo, _commit, operation) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new VcsCheckpointStorageError({
              operation,
              cwd: repo.repoDir,
              stage: "publish",
              cause,
            }),
        ),
      ),
  );

  return { ensure, materialize };
};
