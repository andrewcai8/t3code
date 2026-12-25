import { createClient, createGlobalTransport } from "@namespacelabs/sdk/api";
import { extractClaims, fromBearerToken, loadUserToken } from "@namespacelabs/sdk/auth";
import {
  AccessMode,
  DevBoxService,
  type DevBox,
} from "@namespacelabs/sdk/proto/namespace/private/devbox/devbox_pb";
import { StringMatcher_Operator } from "@namespacelabs/sdk/proto/namespace/stdlib/matchers_pb";
import {
  type DurableProvisionRequest,
  type ProvisionOperation,
  ProvisionResource,
} from "@t3tools/contracts/environmentProvisioning";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProvisionProviderError, type ProvisionProviderPorts } from "./Provisioning.ts";

export const namespaceMacImage = "tahoe-slim";
export const namespaceMacImageSelectors = [
  { name: "macos.version", value: "26.x" },
  { name: "macos.purpose", value: "githubrunner" },
  { name: "image.with", value: "xcode-latest" },
];

const decodeIdentity = Schema.decodeUnknownSync(
  Schema.Struct({
    actor_id: Schema.optional(Schema.String),
    tenant_id: Schema.String.check(Schema.isMinLength(1)),
  }),
);
const decodeResource = Schema.decodeUnknownSync(ProvisionResource);

/**
 * An explicit token is fixed. Otherwise the user token file is read on every
 * issue, so a credential another process rewrites in place (a federated
 * workload token refreshed before its hour runs out) is picked up.
 */
export function namespaceTokenSource(token?: string) {
  return token
    ? fromBearerToken(token)
    : {
        issueToken: async (minDuration: number, force?: boolean) =>
          (await loadUserToken()).issueToken(minDuration, force),
      };
}

/**
 * A user login names its actor, which owns the Macs it creates. A federated
 * workload credential names only its tenant (workspace), so it has no creator.
 */
export async function resolveNamespaceIdentity(token?: string) {
  const claims = decodeIdentity(extractClaims(await namespaceTokenSource(token).issueToken(1_000)));
  return {
    ...(claims.actor_id ? { creator: claims.actor_id } : {}),
    tenantId: claims.tenant_id,
  };
}

export async function createNamespaceAllocationClient(
  options: { readonly token?: string; readonly baseUrl?: string } = {},
) {
  return createClient(
    DevBoxService,
    createGlobalTransport({
      tokenSource: namespaceTokenSource(options.token),
      baseUrl: options.baseUrl ?? "https://private-api.global.namespaceapis.com",
    }),
  );
}

type NamespaceRequest = Extract<DurableProvisionRequest, { provider: "namespace" }>;
type NamespaceAllocationPorts = Pick<ProvisionProviderPorts["Service"], "create" | "recoverCreate">;
export interface NamespaceAllocationConfig {
  readonly identity: Awaited<ReturnType<typeof resolveNamespaceIdentity>>;
  readonly client: Pick<
    Awaited<ReturnType<typeof createNamespaceAllocationClient>>,
    "list" | "fetch"
  >;
  /** Execute with the same frozen Namespace account as the SDK client. */
  readonly execute: (args: ReadonlyArray<string>, signal: AbortSignal) => Promise<void>;
  readonly maxRecoveryPages?: number;
}

const namespaceRequest = Effect.fn("namespaceAllocation.request")(function* (
  operation: ProvisionOperation,
  identity: NamespaceAllocationConfig["identity"],
) {
  if (operation.request.provider !== "namespace")
    return yield* new ProvisionProviderError({
      message: "Namespace cannot allocate another provider's request",
    });
  if (operation.request.image !== namespaceMacImage || !["m", "l"].includes(operation.request.size))
    return yield* new ProvisionProviderError({
      message: "Namespace Mac image or size is not qualified for durable allocation",
    });
  if (
    operation.request.creator !== identity.creator ||
    operation.request.tenantId !== identity.tenantId
  )
    return yield* new ProvisionProviderError({
      message: "Namespace account does not match the persisted request",
    });
  return operation.request;
});

const selectorIdentity = (
  selectors: ReadonlyArray<{ readonly name: string; readonly value: string }>,
) =>
  JSON.stringify(
    selectors
      .map(({ name, value }) => [name, value])
      .sort(([a, av], [b, bv]) => `${a}\0${av}`.localeCompare(`${b}\0${bv}`)),
  );
const imageIdentity = selectorIdentity(namespaceMacImageSelectors);

/** A request's Devbox: the spare it claimed, or the one created under its own id. */
const devboxName = (request: NamespaceRequest) => request.devboxName ?? `t3-${request.requestId}`;

/**
 * With an actor, a Mac is ours only if that actor created it, private to them.
 * Without one (a federated credential), Namespace refuses private Macs, so a
 * Mac is shared with the workspace and ours by tenant alone: the API only
 * shows the credential's tenant, and the name carries our unique request id.
 */
export function namespaceResourceMatches(box: DevBox, request: NamespaceRequest) {
  return (
    box.name === devboxName(request) &&
    (request.creator === undefined || box.creator === request.creator) &&
    box.site === request.region &&
    box.repository === "" &&
    box.imageRef === "" &&
    box.accessMode ===
      (request.creator === undefined ? AccessMode.TENANT_WIDE : AccessMode.USER_PRIVATE) &&
    box.instanceShape?.os === "macos" &&
    box.instanceShape.machineArch === "arm64" &&
    box.instanceShape.virtualCpu === (request.size === "l" ? 12 : 6) &&
    box.instanceShape.memoryMegabytes === (request.size === "l" ? 28672 : 14336) &&
    selectorIdentity(box.instanceShape.selectors) === imageIdentity
  );
}

/** Creation uses the Mac CLI image resolver. Recovery reads every SDK page before adopting anything. */
export function makeNamespaceAllocationPorts(
  config: NamespaceAllocationConfig,
): NamespaceAllocationPorts {
  const discover = async (request: NamespaceRequest, signal: AbortSignal) => {
    const candidates = new Map<string, DevBox>();
    let cursor: Uint8Array = new Uint8Array();
    const cursors = new Set<string>();
    for (let page = 0; ; page += 1) {
      if (page >= (config.maxRecoveryPages ?? 100))
        throw new Error("Namespace recovery pagination incomplete");
      const response = await config.client.list(
        {
          paginationCursor: cursor,
          ...(request.creator === undefined
            ? {}
            : {
                matchCreator: { values: [request.creator], op: StringMatcher_Operator.IS_ANY_OF },
              }),
        },
        { signal, timeoutMs: 30_000 },
      );
      for (const box of response.devboxes)
        if (namespaceResourceMatches(box, request)) candidates.set(box.id, box);
      cursor = response.paginationCursor;
      if (cursor.length === 0) break;
      const identity = Array.from(cursor).join(",");
      if (cursors.has(identity)) throw new Error("Namespace repeated a recovery cursor");
      cursors.add(identity);
    }
    // A claimed spare is a stopped Devbox, and only an activated one has the
    // instance an allocation records. Any exec activates it.
    if (request.devboxName && candidates.size > 0)
      await config.execute(["exec", request.devboxName, "--", "true"], signal);
    const resources = [];
    for (const candidate of candidates.values()) {
      const response = await config.client.fetch(
        { id: candidate.id, returnActivatedInstance: true },
        { signal, timeoutMs: 30_000 },
      );
      if (
        !response.devbox ||
        response.devbox.id !== candidate.id ||
        !namespaceResourceMatches(response.devbox, request)
      )
        throw new Error("Namespace resource changed during discovery");
      if (!response.instanceId)
        throw new Error("Namespace resource is not activated; allocation remains unresolved");
      resources.push(
        decodeResource({
          provider: "namespace",
          devboxId: response.devbox.id,
          devboxName: response.devbox.name,
          instanceId: response.instanceId,
          region: response.devbox.site,
          workspaceDir: response.devbox.workspaceDir,
        }),
      );
    }
    return resources;
  };

  return {
    create: Effect.fn("namespaceAllocation.create")(function* (operation) {
      const request = yield* namespaceRequest(operation, config.identity);
      return yield* Effect.tryPromise({
        try: async (signal) => {
          // Not ephemeral: shutdown must keep the Devbox record and its volume
          // so a paused Mac resumes with everything T3 prepared on it.
          if (!request.devboxName)
            await config.execute(
              [
                "create",
                "--name",
                `t3-${request.requestId}`,
                "--activate",
                "--platform",
                "macos/arm64",
                "--size",
                request.size,
                "--image",
                request.image,
                "--site",
                request.region,
                "--auto_stop_idle_timeout",
                `${request.idleTimeoutMinutes}m`,
                "--no_checkout",
                "--access_mode",
                request.creator === undefined ? "shared" : "private",
              ],
              signal,
            );
          const resources = await discover(request, signal);
          const resource = resources.length === 1 ? resources[0] : undefined;
          if (!resource) throw new Error("Namespace create has no unique matching resource");
          return resource;
        },
        catch: () =>
          new ProvisionProviderError({
            message:
              "Namespace create response is uncertain; recover the existing allocation before proceeding",
          }),
      });
    }),
    recoverCreate: Effect.fn("namespaceAllocation.recoverCreate")(function* (operation) {
      const request = yield* namespaceRequest(operation, config.identity);
      return yield* Effect.tryPromise({
        try: (signal) => discover(request, signal),
        catch: () =>
          new ProvisionProviderError({
            message: "Namespace discovery was incomplete; allocation remains unresolved",
          }),
      });
    }),
  };
}
