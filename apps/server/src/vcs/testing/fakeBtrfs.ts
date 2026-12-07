// @effect-diagnostics nodeBuiltinImport:off - Writes fake executables and reads what they recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

const lines = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];

/**
 * `btrfs` and `cp` that act out a Btrfs volume on any filesystem: a subvolume is a folder, a
 * snapshot is a copy, and the returned FileSystem's `lstat` gives each subvolume inode 256.
 * Pass `env` to commands and `fileSystem` to code that checks for subvolumes.
 */
export const fakeBtrfs = Effect.fn("fakeBtrfs")(function* (options: {
  readonly directory: string;
  /** "noDelete" fails `subvolume delete`, as a volume without `user_subvol_rm_allowed` does. */
  readonly btrfs: "full" | "noDelete" | "missing";
  /** Whether `cp --reflink=always` succeeds. */
  readonly reflink: boolean;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const bin = NodePath.join(options.directory, "bin");
  const log = NodePath.join(options.directory, "commands");
  const subvolumes = NodePath.join(options.directory, "subvolumes");
  const deletesFail = NodePath.join(options.directory, "deletes-fail");
  NodeFS.mkdirSync(bin, { recursive: true });
  const realCp = NodeChildProcess.execFileSync("sh", ["-c", "command -v cp"], {
    encoding: "utf8",
  }).trim();
  const script = (name: string, body: string) =>
    NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  script(
    "cp",
    `echo "cp $*" >> '${log}'
for arg do
  shift
  if [ "$arg" = --reflink=always ]; then ${options.reflink ? "continue" : "exit 1"}; fi
  set -- "$@" "$arg"
done
exec '${realCp}' "$@"`,
  );
  if (options.btrfs !== "missing") {
    script(
      "btrfs",
      `echo "btrfs $*" >> '${log}'
listed() { grep -qxF "$1" '${subvolumes}' 2>/dev/null; }
case "$1 $2" in
  "subvolume create") mkdir "$3" && echo "$3" >> '${subvolumes}' ;;
  "subvolume snapshot") listed "$3" && '${realCp}' -a --no-target-directory "$3" "$4" && echo "$4" >> '${subvolumes}' ;;
  "subvolume delete")
    ${options.btrfs === "noDelete" ? "exit 1" : ""}
    [ -e '${deletesFail}' ] && exit 1
    shift 2
    for target do listed "$target" || exit 1; done
    for target do rm -rf "$target"; grep -vxF "$target" '${subvolumes}' > '${subvolumes}.next'; mv '${subvolumes}.next' '${subvolumes}'; done ;;
  *) exit 1 ;;
esac`,
    );
  }

  const wrapped: FileSystem.FileSystem = {
    ...fileSystem,
    lstat: (target) =>
      fileSystem
        .lstat(target)
        .pipe(
          Effect.map((info) =>
            lines(subvolumes).includes(target) ? { ...info, ino: Option.some(256n) } : info,
          ),
        ),
  };
  return {
    env: { ...environment, PATH: `${bin}:${environment.PATH ?? ""}` },
    fileSystem: wrapped,
    /** Every `btrfs` and `cp` command run so far. */
    commands: () => lines(log),
    markSubvolume: (target: string) => NodeFS.appendFileSync(subvolumes, `${target}\n`),
    failDeletes: () => NodeFS.writeFileSync(deletesFail, ""),
  };
});
