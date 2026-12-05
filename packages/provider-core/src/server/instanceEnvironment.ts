import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment) {
    // An unresolved secret reference carries no value; the registry resolves it for the provider.
    if (typeof variable.value !== "string") continue;
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});

// Git passes these shell-quoted entries to descendants of "git -c". Unlike
// GIT_CONFIG_KEY_n, this variable survives the default Codex shell key filter.
const maintenanceParameters = "'maintenance.auto=false' 'gc.auto=0'";

export function agentGitEnvironment(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): NodeJS.ProcessEnv {
  const key = "GIT_CONFIG_PARAMETERS";
  const keys =
    platform === "win32"
      ? Object.keys(env)
          .filter((name) => name.toUpperCase() === key)
          .sort()
      : [key];
  const current = env[keys[0] ?? key] ?? "";
  const value =
    current === maintenanceParameters || current.endsWith(" " + maintenanceParameters)
      ? current
      : current
        ? current + " " + maintenanceParameters
        : maintenanceParameters;
  return { ...env, ...Object.fromEntries([...keys, key].map((name) => [name, value])) };
}

export const mergeAgentProcessEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  return agentGitEnvironment(
    yield* mergeProviderInstanceEnvironment(environment, baseEnv),
    yield* HostProcess.Platform,
  );
});
