// @effect-diagnostics nodeBuiltinImport:off - a synchronous digest names the repository.
import * as NodeCrypto from "node:crypto";

import type * as Path from "effect/Path";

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
