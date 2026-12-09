// @effect-diagnostics nodeBuiltinImport:off - a synchronous digest names the repository.
import * as NodeCrypto from "node:crypto";

import { VcsCheckpointStorageError } from "@t3tools/contracts";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import type * as VcsDriver from "./VcsDriver.ts";

/**
 * A bare repository T3 owns for one Git common directory. It holds that repository's checkpoint
 * refs and the objects only they reach, and borrows everything else through its alternates file,
 * so the user's repository gains neither.
 */
export interface CheckpointShadowRepo {
  readonly repoDir: string;
  readonly objectsDir: string;
  readonly commonObjectsDir: string;
}

export const shadowRepoFor = (
  path: Path.Path,
  reposDir: string,
  realCommonDir: string,
): CheckpointShadowRepo => {
  const name = NodeCrypto.createHash("sha256").update(realCommonDir).digest("hex").slice(0, 16);
  const repoDir = path.join(reposDir, `${name}.git`);
  return {
    repoDir,
    objectsDir: path.join(repoDir, "objects"),
    commonObjectsDir: path.join(realCommonDir, "objects"),
  };
};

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

export const make = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) => {
  const ready = new Set<string>();
  const locks = new Map<string, Semaphore.Semaphore>();

  const initialize = Effect.fnUntraced(function* (
    repo: CheckpointShadowRepo,
    cwd: string,
    operation: string,
  ) {
    const alternates = `${quoteGitPatchPath(repo.commonObjectsDir)}\n`;
    const alternatesFile = (repoDir: string) => path.join(repoDir, "objects", "info", "alternates");
    if (yield* fileSystem.exists(path.join(repo.repoDir, "HEAD"))) {
      const current = yield* fileSystem
        .readFileString(alternatesFile(repo.repoDir))
        .pipe(Effect.orElseSucceed(() => ""));
      if (current === alternates) return;
      const staged = `${alternatesFile(repo.repoDir)}.tmp`;
      yield* fileSystem.writeFileString(staged, alternates);
      yield* fileSystem.rename(staged, alternatesFile(repo.repoDir));
      return;
    }
    const reposDir = path.dirname(repo.repoDir);
    yield* fileSystem.makeDirectory(reposDir, { recursive: true });
    // Built aside and renamed into place, so no reader ever sees one without its alternates.
    const staging = yield* fileSystem.makeTempDirectory({ directory: reposDir, prefix: ".init-" });
    yield* Effect.gen(function* () {
      const format = yield* execute({
        operation,
        cwd,
        args: ["rev-parse", "--show-object-format"],
        allowNonZeroExit: true,
      });
      yield* execute({
        operation,
        cwd: staging,
        args: [
          "init",
          "--bare",
          "--quiet",
          "--template=",
          ...(format.exitCode === 0 && format.stdout.trim() === "sha256"
            ? ["--object-format=sha256"]
            : []),
        ],
      });
      yield* fileSystem.writeFileString(alternatesFile(staging), alternates);
      yield* fileSystem.rename(staging, repo.repoDir).pipe(
        // Another server sharing this state directory got there first.
        Effect.catch((cause) =>
          Effect.flatMap(fileSystem.exists(path.join(repo.repoDir, "HEAD")), (exists) =>
            exists ? Effect.void : Effect.fail(cause),
          ),
        ),
      );
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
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
