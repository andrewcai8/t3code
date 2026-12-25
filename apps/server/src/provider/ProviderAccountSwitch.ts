/**
 * Moves one of this server's provider instances onto another account while it runs, for the host
 * that provisioned this machine. The instance is rebuilt from settings and only the moving chat's
 * live session is released, so its next turn resumes the same native session on the new login.
 *
 * @module provider/ProviderAccountSwitch
 */
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  GuestAccountSwitchInput,
  GuestAccountSwitchResult,
} from "@t3tools/contracts/environmentControl";
import {
  defaultInstanceIdForDriver,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { credentialVariables } from "../environmentControl/ProvisioningProviderProfile.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { accountSwitchContinuation } from "../orchestration-v2/accountSwitchContinuation.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { resolveClaudeHomePath } from "./Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";

export class ProviderAccountSwitchError extends Schema.TaggedError<ProviderAccountSwitchError>()(
  "ProviderAccountSwitchError",
  {
    stage: Schema.Literals(["read-thread", "write-login", "update-settings", "release"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The provider account could not be switched.";
  }
}

/**
 * A run in one of these states has started, and releasing its session would cut its turn or the
 * background work a `waiting` run drains. A queued run, held or not, has not started: it is left
 * to run on the new account.
 */
const RUN_IN_FLIGHT: ReadonlySet<string> = new Set(["preparing", "starting", "running", "waiting"]);

/** How long a switch waits for the provider instance to be rebuilt on its new login. */
const RELOAD_TIMEOUT = "30 seconds";

export class ProviderAccountSwitch extends Context.Service<
  ProviderAccountSwitch,
  {
    readonly switchAccount: (
      input: GuestAccountSwitchInput,
    ) => Effect.Effect<GuestAccountSwitchResult, ProviderAccountSwitchError>;
  }
>()("t3/provider/ProviderAccountSwitch") {}

const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsModule.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const registryMutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const switching = yield* Semaphore.make(1);

  /** The login file the driver's CLI reads before any credential variable. */
  const loginFilePath = Effect.fnUntraced(function* (instance: ProviderInstanceConfig) {
    if (instance.driver === "codex") {
      const layout = yield* resolveCodexHomeLayout(
        yield* decodeCodexSettings(instance.config ?? {}),
      );
      return path.join(layout.effectiveHomePath ?? layout.sharedHomePath, "auth.json");
    }
    const config = yield* decodeClaudeSettings(instance.config ?? {});
    const configDir = yield* resolveClaudeHomePath(
      config,
      yield* mergeProviderInstanceEnvironment(instance.environment ?? []),
    );
    return path.join(configDir, ".credentials.json");
  });

  const writeLoginFile = Effect.fnUntraced(function* (filePath: string, contents: Uint8Array) {
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.switching`;
    yield* fs.writeFile(temporary, contents, { mode: 0o600 });
    yield* fs.rename(temporary, filePath);
  });

  /** The instance as it reads with the new account's login in place of the old one's. */
  const withAccount = (
    current: ProviderInstanceConfig,
    input: GuestAccountSwitchInput,
  ): ProviderInstanceConfig => {
    const names = credentialVariables[input.driver];
    const environment: ProviderInstanceEnvironmentVariable[] = [
      ...(current.environment ?? []).filter((variable) => !names.includes(variable.name)),
      ...(input.credential.kind === "environment"
        ? input.credential.variables.map(({ name, value }) => ({ name, value, sensitive: true }))
        : []),
    ];
    const { displayName: _previousName, ...rest } = current;
    // A Claude setup token cannot name its account, so the email travels with it.
    const config =
      input.driver === "claudeAgent"
        ? withAccountEmail(current.config, input.accountEmail)
        : current.config;
    return {
      ...rest,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(config === undefined ? {} : { config }),
      environment,
    };
  };

  /**
   * Waits until the registry holds a rebuilt instance; it hides the instance while rebuilding, so
   * a missing one is not rebuilt yet. A turn started before then would open on the old login. An
   * instance that never rebuilds, such as one whose config no longer decodes, waits out the timeout.
   */
  const awaitRebuilt = (instanceId: ProviderInstanceId, previous: ProviderInstance) =>
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* instances.subscribeChanges;
        let current = yield* instances.getInstance(instanceId);
        while (current === undefined || current === previous) {
          yield* PubSub.take(changes);
          current = yield* instances.getInstance(instanceId);
        }
      }),
    ).pipe(
      Effect.timeoutOption(RELOAD_TIMEOUT),
      Effect.flatMap((rebuilt) =>
        Option.isSome(rebuilt)
          ? Effect.void
          : Effect.logWarning("provider instance was not rebuilt after an account switch", {
              instanceId,
            }),
      ),
    );

  const readThread = (threadId: GuestAccountSwitchInput["threadId"]) =>
    threads
      .getThreadRecords(threadId, ["runs", "providerSessions"])
      .pipe(
        Effect.mapError((cause) => new ProviderAccountSwitchError({ stage: "read-thread", cause })),
      );
  const busy = (records: { readonly runs: ReadonlyArray<{ readonly status: string }> }) =>
    records.runs.some((run) => RUN_IN_FLIGHT.has(run.status));

  const switchAccount = Effect.fn("ProviderAccountSwitch.switchAccount")(function* (
    input: GuestAccountSwitchInput,
  ) {
    const instanceId = defaultInstanceIdForDriver(ProviderDriverKind.make(input.driver));
    if (busy(yield* readThread(input.threadId)))
      return {
        kind: "refused",
        reason: "busy",
        message: "This chat is working. Switch accounts once its turn ends.",
      } satisfies GuestAccountSwitchResult;
    const before = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) => new ProviderAccountSwitchError({ stage: "update-settings", cause }),
      ),
    );
    const current = before.providerInstances[instanceId];
    const names = credentialVariables[input.driver];
    if (
      current === undefined ||
      current.driver !== input.driver ||
      (input.credential.kind === "environment" &&
        input.credential.variables.some(({ name }) => !names.includes(name)))
    )
      return {
        kind: "refused",
        reason: "unsupported",
        message: "This machine has no account of that provider to switch.",
      } satisfies GuestAccountSwitchResult;
    const loginFile = yield* loginFilePath(current).pipe(
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new ProviderAccountSwitchError({ stage: "write-login", cause })),
    );
    // A login file wins over credential variables, so a file login lands before settings name the
    // account, and a variable login only removes the file once settings carry the variable.
    if (input.credential.kind === "file")
      yield* writeLoginFile(loginFile, Buffer.from(input.credential.contentsBase64, "base64")).pipe(
        Effect.mapError((cause) => new ProviderAccountSwitchError({ stage: "write-login", cause })),
      );
    const previous = yield* instances.getInstance(instanceId);
    const after = yield* settings
      .updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: withAccount(current, input),
      })
      .pipe(
        Effect.mapError(
          (cause) => new ProviderAccountSwitchError({ stage: "update-settings", cause }),
        ),
      );
    if (input.credential.kind === "environment")
      yield* fs
        .remove(loginFile, { force: true })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderAccountSwitchError({ stage: "write-login", cause }),
          ),
        );
    const instanceBefore = deriveProviderInstanceConfigMap(before)[instanceId];
    const instanceAfter = deriveProviderInstanceConfigMap(after)[instanceId];
    if (previous !== undefined && !Equal.equals(instanceBefore, instanceAfter)) {
      // The registry keeps the live instance through a rename, and its processes hold the old login.
      if (
        instanceBefore !== undefined &&
        instanceAfter !== undefined &&
        ProviderInstanceRegistry.runtimeEqual(instanceBefore, instanceAfter)
      )
        yield* registryMutator.rebuild([instanceId]);
      yield* awaitRebuilt(instanceId, previous);
    }
    // A turn may have started once the instance rebuilt. Releasing its session would cut it, so
    // the chat keeps it and runs on the new login from its next session.
    const latest = yield* readThread(input.threadId);
    if (busy(latest))
      return { kind: "switched", continued: false } satisfies GuestAccountSwitchResult;
    yield* Effect.forEach(
      latest.providerSessions.filter(
        (session) =>
          session.providerInstanceId === instanceId &&
          session.status !== "stopped" &&
          session.status !== "error",
      ),
      (session) =>
        sessions.release({
          providerSessionId: session.id,
          reason: "manual_shutdown",
          detail: "Provider account switched.",
        }),
      { discard: true },
    ).pipe(Effect.mapError((cause) => new ProviderAccountSwitchError({ stage: "release", cause })));
    const stopped = latestExecutedRun(latest.runs);
    if (
      input.continueRunId === undefined ||
      stopped?.id !== input.continueRunId ||
      (stopped.status !== "interrupted" && stopped.status !== "failed")
    )
      return { kind: "switched", continued: false } satisfies GuestAccountSwitchResult;
    // Keyed by the run, so a retried switch continues it once.
    const continuation = `account-switch:${input.continueRunId}`;
    const continued = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(continuation),
        messageId: MessageId.make(continuation),
        threadId: input.threadId,
        // Not a manual continuation: those resume natively and drop the text.
        text: accountSwitchContinuation(input.continuationPrompt ?? after.continuationPrompt),
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        // The account already moved. A continuation that fails to send leaves the chat for its
        // user to resume.
        Effect.catch((cause) =>
          Effect.logWarning("provider account switched without continuing its run", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    return { kind: "switched", continued } satisfies GuestAccountSwitchResult;
  });

  return ProviderAccountSwitch.of({
    switchAccount: Effect.fn("ProviderAccountSwitch.switchAccount")(function (input) {
      return switching.withPermits(1)(switchAccount(input));
    }),
  });
});

/** A Claude instance's config naming the new account's email, or none when it has no email. */
const withAccountEmail = (config: unknown, accountEmail: string | undefined) => {
  const { accountEmail: _previous, ...rest } = Predicate.isObject(config)
    ? (config as Record<string, unknown>)
    : {};
  return accountEmail ? { ...rest, accountEmail } : rest;
};

export const layer = Layer.effect(ProviderAccountSwitch, make);
