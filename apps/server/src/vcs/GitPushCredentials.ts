import type { ServerSettingsError, SettingsSecretUnresolvedError } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as GitHub from "@t3tools/source-control-github/shared/definition";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Saved host credentials only; an absent credential leaves Git's own authentication intact. */
export const GitPushCredentials = Context.Reference<{
  readonly saved: (
    host: string,
  ) => Effect.Effect<
    Option.Option<Redacted.Redacted<string>>,
    ServerSettingsError | SettingsSecretUnresolvedError
  >;
}>("t3/vcs/GitPushCredentials", {
  defaultValue: () => ({ saved: () => Effect.succeedNone }),
});

export const layer = Layer.effect(
  GitPushCredentials,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const secrets = yield* SecretResolver.SecretResolver;
    return {
      saved: Effect.fn("GitPushCredentials.saved")(function* (host: string) {
        const settings = yield* serverSettings.getSettings;
        const github = readSourceControlHostSettings(
          GitHub.settings,
          settings.sourceControlHosts[GitHub.definition.kind],
        );
        if (github.hosts[host]?.enabled === false || !Object.hasOwn(github.tokens, host))
          return Option.none();
        const token = (yield* requireSettingsSecret(secrets, github.tokens[host]!)).trim();
        return token ? Option.some(Redacted.make(token)) : Option.none();
      }),
    };
  }),
).pipe(Layer.provide(SecretResolverLayer.layer));
