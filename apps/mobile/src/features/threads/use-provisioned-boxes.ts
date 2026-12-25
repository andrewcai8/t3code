import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { connectionBox } from "@t3tools/client-runtime/connection";
import { createRunningBoxDemandAtom } from "@t3tools/client-runtime/state/boxDemand";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useEffect, useMemo } from "react";
import { environmentCatalog } from "../../connection/catalog";
import { useServerConfigs } from "../../state/entities";
import { hydrateProvisionStorage } from "../../state/provision-storage";
import { provisionedSandboxLeases } from "../../state/provision-stores";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { useThreadLifecycleOverlaySync } from "../../state/use-thread-lifecycle-overlay-sync";
import { provisioningHostIds } from "./new-task-cloud-placement";

function useProvisioningHostIds(serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>) {
  const { connectedEnvironments } = useRemoteConnectionStatus();
  return useMemo(
    () => provisioningHostIds(serverConfigs, connectedEnvironments),
    [serverConfigs, connectedEnvironments],
  );
}

/**
 * The cloud boxes a new task never starts on, each mapped to the host that provisioned it: every
 * saved box but one this phone just started and no chat has taken yet.
 */
export function useOtherChatBoxes(): ReadonlyMap<EnvironmentId, EnvironmentId> {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  // The lease store is not reactive, and a box leaves it once its first chat starts, so the
  // boxes are read on every render and the map is rebuilt only when they change.
  const key = JSON.stringify(
    [...catalog.entries].flatMap(([environmentId, entry]) => {
      const box = connectionBox(entry.target);
      return box === null || provisionedSandboxLeases.awaitsFirstChat(environmentId)
        ? []
        : [[environmentId, box.managerId]];
    }),
  );
  return useMemo(
    () => new Map(JSON.parse(key) as ReadonlyArray<[EnvironmentId, EnvironmentId]>),
    [key],
  );
}

const runningBoxDemandAtom = createRunningBoxDemandAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  threadsAtom: environmentThreadShells.environmentThreadsAtom,
  provisionedBoxes: serverEnvironment.provisionedBoxes,
  demandAtom: environmentCatalog.demandAtom,
});

/**
 * Keeps this phone's boxes in line with the lists its hosts report, so every cloud chat a host
 * knows lists here and gone ones stop dialing, and keeps a box connected while a turn runs on it.
 * A box saved before boxes were marked is also found in this phone's leases. Mount once, app-wide.
 */
export function useCloudBoxes(): void {
  const hostIds = useProvisioningHostIds(useServerConfigs());
  const lists = useAtomValue(serverEnvironment.hostBoxLists(hostIds));
  const catalogReady = useAtomValue(environmentCatalog.catalogValueAtom).isReady;
  const markBoxes = useAtomCommand(environmentCatalog.markBoxes);
  const syncHostBoxes = useAtomCommand(environmentCatalog.syncHostBoxes);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reloads the persisted lease store and marks its boxes once the catalog is ready; the store is external.
  useEffect(() => {
    if (!catalogReady) return;
    // The lease store was made before the phone's provisioning file was read.
    void hydrateProvisionStorage().then(() => {
      provisionedSandboxLeases.reload();
      void markBoxes(provisionedSandboxLeases.boxes());
    });
  }, [catalogReady, markBoxes]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs each host's box listing into the catalog whenever the listing changes.
  useEffect(() => {
    void syncHostBoxes(lists);
  }, [lists, syncHostBoxes]);
  useAtomMount(runningBoxDemandAtom);
}

/**
 * App-wide cloud box upkeep: keeps this phone's boxes in line with their hosts, and persists and
 * flushes settle and delete commands made while a box was offline. Mount once.
 */
export function CloudBoxesWorker(): null {
  useCloudBoxes();
  useThreadLifecycleOverlaySync();
  return null;
}
