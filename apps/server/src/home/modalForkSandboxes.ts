import type { ModalCopySpec } from "../environmentControl/ModalRuntime.ts";
import { makeModalBoxes } from "../environmentControl/ModalRuntime.ts";
import type { ForkSandboxes, ModalPlatform, SandboxSize } from "./worktreeForksConfig.ts";

/**
 * What tools would otherwise size themselves by in a copy that bursts: Modal sets
 * OMP_NUM_THREADS=1 under a one-core request, which `nproc` reports, and Node takes its heap limit
 * from the memory at boot, before the vm grows. Modal alone enforces the size as asked, so only its
 * copies are told their memory limit; an E2B copy's total memory is already its own.
 */
const sizeEnv = (size: SandboxSize): Readonly<Record<string, string>> => ({
  T3_FORK_MEMORY_LIMIT_MIB: String(size.memoryMiB),
  ...(size.cpuRequest < size.cpu ? { OMP_NUM_THREADS: String(size.cpu) } : {}),
  ...(size.memoryRequestMiB < size.memoryMiB
    ? { NODE_OPTIONS: `--max-old-space-size=${Math.floor(size.memoryMiB / 2)}` }
    : {}),
});

/**
 * A sandbox booted from `imageId`, on the vm runtime, which ran a megpt-mono test shard in half
 * the time gVisor took. Egress stays open, like the host it stands in for.
 */
const copySpec = (
  platform: ModalPlatform,
  input: {
    readonly imageId: string;
    readonly size: SandboxSize;
    readonly lifetimeMs: number;
    readonly tags: Readonly<Record<string, string>>;
  },
): ModalCopySpec => ({
  app: platform.app,
  ...(platform.environment === undefined ? {} : { environment: platform.environment }),
  imageId: input.imageId,
  runtime: "vm",
  timeoutMs: input.lifetimeMs,
  sizing: {
    cpu: input.size.cpuRequest,
    cpuLimit: input.size.cpu,
    memoryMiB: input.size.memoryRequestMiB,
    memoryLimitMiB: input.size.memoryMiB,
  },
  tags: input.tags,
  egress: { domains: [], cidrs: [] },
  env: sizeEnv(input.size),
});

export const makeModalForkSandboxes = (platform: ModalPlatform): ForkSandboxes => {
  const boxes = makeModalBoxes(platform);
  return {
    createCopy: (input) => boxes.createCopy(copySpec(platform, input)),
    exec: boxes.exec,
    execStream: boxes.execStream,
    upload: boxes.upload,
    download: boxes.download,
    saveDisk: boxes.saveDisk,
    deleteImage: boxes.deleteImage,
    // Modal deletes a base and an upload image at their own ttl.
    pruneImages: async () => undefined,
    terminate: boxes.terminate,
    list: (tags) => boxes.list(platform.app, platform.environment, tags),
    accountRunning: null,
    // Modal bills max(request, use), so a copy's reservation already follows its use.
    sizing: null,
    directoryImages: { save: boxes.saveDirectory, mount: boxes.mountImage },
  };
};
