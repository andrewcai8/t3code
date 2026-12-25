import type { ProvisionedChat } from "@t3tools/contracts/environmentControl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { withHostChat } from "../connection/hostBoxSync.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { ShellCacheOrigin } from "../platform/persistence.ts";
import type { EnvironmentShellState } from "./shell.ts";

/**
 * The state a box's shell takes from its host's newer read of the box's chat, or null to keep its
 * own. Only a shell whose own stream is not running takes one; a live or synchronizing stream is
 * the box itself and outranks any copy.
 */
function adoptHostChat(
  current: EnvironmentShellState,
  chat: ProvisionedChat,
): EnvironmentShellState | null {
  if (current.status === "live" || current.status === "synchronizing") return null;
  const snapshot = withHostChat(current.snapshot, chat);
  return snapshot === null
    ? null
    : { ...current, snapshot: Option.some(snapshot), status: "cached" };
}

/**
 * Feeds a box's shell its chat as its host lists it in the registry: the shell takes each newer
 * one while it is not live. Does nothing without a registry in context.
 */
export const followHostChat = Effect.fn("EnvironmentShellState.followHostChat")(function* (
  state: SubscriptionRef.SubscriptionRef<EnvironmentShellState>,
  origin: Ref.Ref<ShellCacheOrigin | undefined>,
) {
  const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
  if (Option.isNone(registry)) return;
  const environmentId = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target.environmentId;
  // Re-checked as the status settles, so a chat that arrives while the shell starts is kept.
  yield* SubscriptionRef.changes(registry.value.hostChats).pipe(
    Stream.map((held) => held.get(environmentId)?.chat),
    Stream.changesWith(
      (left, right) =>
        left === right ||
        (left !== undefined && right !== undefined && left.sequence === right.sequence),
    ),
    Stream.switchMap((chat) =>
      chat === undefined
        ? Stream.empty
        : SubscriptionRef.changes(state).pipe(
            Stream.map(({ status }) => status),
            Stream.changes,
            Stream.as(chat),
          ),
    ),
    Stream.runForEach((chat) =>
      Effect.gen(function* () {
        if (adoptHostChat(yield* SubscriptionRef.get(state), chat) === null) return;
        // The copy's sequence is no cursor. Resuming from it would skip the box's other events,
        // so the next subscription reloads the snapshot. Cleared first, so no subscription can
        // read the copy's sequence as its own.
        yield* Ref.set(origin, undefined);
        yield* SubscriptionRef.update(state, (current) => adoptHostChat(current, chat) ?? current);
      }),
    ),
    Effect.forkScoped,
  );
});
