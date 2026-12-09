import { VcsCheckpointStorageError } from "@t3tools/contracts";
import { quoteGitPatchPath, unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import type * as VcsDriver from "./VcsDriver.ts";

export interface CheckpointShadowRepo {
  readonly repoDir: string;
  readonly objectsDir: string;
  readonly commonObjectsDir: string;
}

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

const alternatesFile = (path: Path.Path, repoDir: string) =>
  path.join(repoDir, "objects", "info", "alternates");

/**
 * Copies the source repository's shallow boundary into the shadow, because `git gc` walks
 * checkpoint parents into the source's history and fails at a parent a shallow clone lacks.
 */
export const syncShallow = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  random: SecureRandom.SecureRandom["Service"],
  repoDir: string,
) {
  const [source = ""] = (yield* fileSystem.readFileString(alternatesFile(path, repoDir))).split(
    "\n",
  );
  const sourceShallow = path.join(path.dirname(unquoteGitPatchPath(source)), "shallow");
  const shallow = path.join(repoDir, "shallow");
  if (!(yield* fileSystem.exists(sourceShallow))) {
    yield* fileSystem.remove(shallow, { force: true });
    return;
  }
  const staged = `${shallow}.${yield* random.uuidV4()}.tmp`;
  yield* fileSystem.copyFile(sourceShallow, staged);
  yield* fileSystem.rename(staged, shallow);
});

export const make = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  random: SecureRandom.SecureRandom["Service"],
) => {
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
    alternates: string,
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
      yield* fileSystem.writeFileString(alternatesFile(path, staging), alternates);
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
    const alternates = `${quoteGitPatchPath(repo.commonObjectsDir)}\n`;
    const target = alternatesFile(path, repo.repoDir);
    if (yield* fileSystem.exists(path.join(repo.repoDir, "HEAD"))) {
      const current = yield* fileSystem.readFileString(target).pipe(Effect.orElseSucceed(() => ""));
      if (current === alternates) return;
      const staged = `${target}.${yield* random.uuidV4()}.tmp`;
      yield* fileSystem.writeFileString(staged, alternates);
      yield* fileSystem.rename(staged, target);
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
    yield* createAtomically(repo, objectFormat, alternates, operation);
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

  return { ensure };
};
