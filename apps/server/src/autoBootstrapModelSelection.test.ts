import { assert, it } from "@effect/vitest";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { autoBootstrapModelSelection } from "./autoBootstrapModelSelection.ts";
import { getAutoBootstrapThreadModelSelection } from "./serverRuntimeStartup.ts";

it("uses the canonical Codex model for auto-bootstrap when Codex is enabled", () => {
  assert.deepEqual(
    autoBootstrapModelSelection(DEFAULT_SERVER_SETTINGS, getAutoBootstrapThreadModelSelection()),
    { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL },
  );
});

it("bootstraps a provisioned box on the one provider it enabled", () => {
  const claudeOnlySettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("codex")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: false,
      },
    },
  };
  assert.deepEqual(
    autoBootstrapModelSelection(claudeOnlySettings, getAutoBootstrapThreadModelSelection()),
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")]!,
    },
  );
});
