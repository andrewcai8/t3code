import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountLoad } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ProvisionOperationStore } from "./ProvisionOperationStore.ts";
import { leaseAccounts, type ProvisionedLeaseRegistry } from "./ProvisionedLeaseRegistry.ts";
import { tryCloudPromise } from "./cloudPromiseError.ts";

const requestAccounts = (request: {
  readonly providerInstanceId: string;
  readonly companionInstanceIds?: ReadonlyArray<string> | undefined;
}) =>
  [request.providerInstanceId, ...(request.companionInstanceIds ?? [])].map((id) =>
    ProviderInstanceId.make(id),
  );

/** One entry per local thread with a run in flight, named by its provider instance. */
const localSessions = (sql: SqlClient.SqlClient) =>
  sql<{ readonly providerInstanceId: string; readonly threads: number }>`
    SELECT provider_instance_id AS "providerInstanceId", COUNT(DISTINCT thread_id) AS threads
    FROM orchestration_v2_projection_runs
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND provider_instance_id IS NOT NULL
    GROUP BY provider_instance_id
  `.pipe(
    Effect.map((rows) =>
      rows.flatMap(({ providerInstanceId, threads }) =>
        Array.from({ length: threads }, () => ProviderInstanceId.make(providerInstanceId)),
      ),
    ),
    Effect.catch((cause) =>
      Effect.as(Effect.logDebug("local sessions unread for account load", { cause }), []),
    ),
  );

const toLoad = (sessions: ReadonlyArray<ProviderInstanceId>) => {
  const load = new Map<ProviderInstanceId, number>();
  for (const id of sessions) load.set(id, (load.get(id) ?? 0) + 1);
  return load satisfies AccountLoad;
};

/** Sessions running on each account of this host's own threads, for routing a new local chat. */
export const readLocalAccountLoad = (sql: SqlClient.SqlClient) =>
  Effect.map(localSessions(sql), toLoad);

/**
 * Sessions already running on each account, for routing a new cloud chat.
 * A cloud box counts once per account it runs, from the moment its request is saved until it is
 * cancelled; a local thread counts once while a run is in flight on its provider instance.
 * A source that cannot be read counts as zero, so routing degrades to usage alone.
 */
export const readAccountLoad = (
  leases: Pick<ProvisionedLeaseRegistry, "awake">,
  sql: SqlClient.SqlClient,
  operations: Pick<ProvisionOperationStore["Service"], "listUnresolved">,
) =>
  Effect.all(
    {
      boxes: tryCloudPromise("readAwakeLeases", async () =>
        (await leases.awake()).flatMap((lease) =>
          leaseAccounts(lease).map((id) => ProviderInstanceId.make(id)),
        ),
      ).pipe(
        Effect.catch((cause) =>
          Effect.as(Effect.logDebug("cloud leases unread for account load", { cause }), []),
        ),
      ),
      provisioning: operations.listUnresolved.pipe(
        Effect.map((unresolved) =>
          unresolved.flatMap((operation) =>
            operation.state.kind === "cancel_requested" ? [] : requestAccounts(operation.request),
          ),
        ),
        Effect.catch((cause) =>
          Effect.as(Effect.logDebug("provisioning boxes unread for account load", { cause }), []),
        ),
      ),
      local: localSessions(sql),
    },
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map(({ boxes, provisioning, local }) => toLoad([...boxes, ...provisioning, ...local])),
  );
