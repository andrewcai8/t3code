import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { createRunningBoxDemandAtom } from "@t3tools/client-runtime/state/boxDemand";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useCloudHosts } from "./cloudHosts";
import { provisionedSandboxLeases } from "./provisionedSandboxLeases";

const NO_DEMAND = Atom.make(null).pipe(Atom.withLabel("web-environment-demand:none"));

/** Keeps a cloud box connected while mounted. Any other environment is unaffected. */
export function useBoxDemand(environmentId: EnvironmentId | null): void {
  useAtomMount(environmentId === null ? NO_DEMAND : environmentCatalog.demandAtom(environmentId));
}

/** Holds a box connected until the returned release runs, as while pairing or joining it. */
export function holdBoxDemand(environmentId: EnvironmentId): () => void {
  return appAtomRegistry.mount(environmentCatalog.demandAtom(environmentId));
}

const runningBoxDemandAtom = createRunningBoxDemandAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  threadsAtom: environmentThreadShells.environmentThreadsAtom,
  provisionedBoxes: serverEnvironment.provisionedBoxes,
  demandAtom: environmentCatalog.demandAtom,
});

/**
 * Keeps this device's boxes in line with the lists the connected hosts report, so every cloud
 * chat a host knows lists here and gone ones stop dialing, and keeps a box connected while a turn
 * runs on it. Boxes saved before they were marked are also found in this device's leases.
 */
export function CloudBoxes() {
  const catalogReady = useAtomValue(environmentCatalog.catalogValueAtom).isReady;
  const markBoxes = useAtomCommand(environmentCatalog.markBoxes);
  const syncHostBoxes = useAtomCommand(environmentCatalog.syncHostBoxes);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Marks this device's leased boxes in the catalog once it is ready; the lease store is external.
  useEffect(() => {
    if (!catalogReady) return;
    void markBoxes(provisionedSandboxLeases.boxes());
  }, [catalogReady, markBoxes]);

  const hosts = useCloudHosts();
  const hostIds = hosts.map((host) => host.environmentId);
  const lists = useAtomValue(serverEnvironment.hostBoxLists(hostIds));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs each host's box listing into the catalog whenever the listing changes.
  useEffect(() => {
    void syncHostBoxes(lists);
  }, [lists, syncHostBoxes]);

  useAtomMount(runningBoxDemandAtom);
  return null;
}
