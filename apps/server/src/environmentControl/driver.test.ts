import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SandboxError, SandboxNotFoundError, type SandboxNetworkInfo } from "e2b";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentControlConfig } from "./config.ts";
import { createCloudDriver, ProvisionedSandboxMissing } from "./driver.ts";

const sdk = vi.hoisted(() => ({
  getInfo: vi.fn(),
  setTimeout: vi.fn(),
  updateNetwork: vi.fn(),
  connect: vi.fn(),
  kill: vi.fn(),
  pause: vi.fn(),
  fetch: vi.fn(),
  describe: vi.fn(),
  issueToken: vi.fn().mockResolvedValue("local-session-token"),
  loadUserToken: vi.fn(),
  fromBearerToken: vi.fn(),
}));
vi.mock("e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("e2b")>()),
  Sandbox: {
    getInfo: sdk.getInfo,
    connect: sdk.connect,
    kill: sdk.kill,
    pause: sdk.pause,
    setTimeout: sdk.setTimeout,
    updateNetwork: sdk.updateNetwork,
  },
}));
vi.mock("@namespacelabs/sdk/auth", () => ({
  loadUserToken: sdk.loadUserToken.mockImplementation(async () => ({ issueToken: sdk.issueToken })),
  fromBearerToken: sdk.fromBearerToken.mockImplementation((token: string) => ({
    issueToken: async () => token,
  })),
}));
vi.mock("@namespacelabs/sdk/api", () => ({
  createClient: (
    _service: unknown,
    transport: { tokenSource?: { issueToken: (minimum: number) => Promise<string> } },
  ) => ({
    fetch: async (...args: unknown[]) => {
      await transport.tokenSource?.issueToken(60_000);
      return sdk.fetch(...args);
    },
    describeInstance: sdk.describe,
  }),
  createGlobalTransport: (options: unknown) => options,
  createRegionTransport: () => ({}),
}));
const target = {
  environmentId: EnvironmentId.make("cloud"),
  label: "Cloud",
  hostId: "host",
  operatorToken: "secret-token",
  machine: { provider: "e2b", sandboxId: "target", metadata: { owner: "test" } },
} satisfies EnvironmentControlConfig["targets"][number];
const config: EnvironmentControlConfig = {
  e2bApiKey: "secret-key",
  broker: {
    sandboxId: "broker",
    metadata: { owner: "test" },
    url: "https://controller.invalid",
    ingressKey: "secret-ingress",
  },
  targets: [target],
};
function info(state: "paused" | "running", sandboxId = "broker") {
  return { sandboxId, state, metadata: { owner: "test" }, lifecycle: { onTimeout: "pause" } };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("E2B resume network reconciliation", () => {
  const input = {
    leaseId: "retained",
    sandboxId: "retained",
    providerInstanceId: "codex",
    environmentId: "child",
  };
  const managedConfig = { ...config, provisioning: { egressAllow: ["openrouter.ai"] } };
  const stale: SandboxNetworkInfo = { allowOut: ["github.com"], denyOut: ["0.0.0.0/0"] };
  const desired: SandboxNetworkInfo = { allowOut: ["openrouter.ai"], denyOut: ["0.0.0.0/0"] };
  function retained(network: SandboxNetworkInfo, state: "paused" | "running" = "running") {
    return {
      sandboxId: input.sandboxId,
      state,
      metadata: { purpose: "t3-environment", account: "codex" },
      network,
    };
  }
  function resumeWith(network: SandboxNetworkInfo, verified = network) {
    sdk.getInfo
      .mockResolvedValueOnce(retained(stale, "paused"))
      .mockResolvedValueOnce(retained(network))
      .mockResolvedValue(retained(verified));
    sdk.connect.mockResolvedValue({ sandboxId: input.sandboxId });
    sdk.updateNetwork.mockResolvedValue(undefined);
    return createCloudDriver(managedConfig).resume(input);
  }

  it("replaces the restored policy only after connecting and verifies the effective policy", async () => {
    sdk.connect.mockImplementationOnce(async () => {
      expect(sdk.updateNetwork).not.toHaveBeenCalled();
      expect(sdk.getInfo).toHaveBeenCalledTimes(1);
    });
    await expect(resumeWith(stale, desired)).resolves.toEqual({});
    expect(sdk.updateNetwork).toHaveBeenCalledExactlyOnceWith(
      "retained",
      { ...desired, allowInternetAccess: true },
      { apiKey: "secret-key", requestTimeoutMs: 15_000 },
    );
    expect(sdk.getInfo).toHaveBeenCalledTimes(3);
    await expect(createCloudDriver(managedConfig).resume(input)).resolves.toEqual({});
    expect(sdk.updateNetwork).toHaveBeenCalledTimes(1);
  });

  it("does not update a matching policy, including an authenticated proxy", async () => {
    await expect(
      resumeWith({
        ...desired,
        allowOut: ["OPENROUTER.AI", "openrouter.ai"],
        egressProxy: { address: "socks5://proxy.example:1080", username: "account" },
      }),
    ).resolves.toEqual({});
    expect(sdk.updateNetwork).not.toHaveBeenCalled();
  });

  it.each([
    { sandboxId: "another" },
    { metadata: { purpose: "another", account: "codex" } },
    { metadata: { purpose: "t3-environment", account: "another" } },
  ])("refuses changed ownership before any mutation %j", async (changed) => {
    sdk.getInfo.mockResolvedValue({ ...retained(stale, "paused"), ...changed });
    await expect(createCloudDriver(managedConfig).resume(input)).rejects.toThrow("ownership");
    expect(sdk.connect).not.toHaveBeenCalled();
    expect(sdk.updateNetwork).not.toHaveBeenCalled();
  });

  it("preserves transforms and an unauthenticated proxy without sending ingress settings", async () => {
    const preserved = {
      rules: {
        "api.example.com": [
          { transform: { headers: { authorization: "Bearer ${e2b.identity.tokens.test}" } } },
        ],
      },
      egressProxy: { address: "socks5://proxy.example:1080" },
      allowPublicTraffic: false,
      maskRequestHost: "custom.example",
      httpsPorts: [8443],
    };
    await expect(
      resumeWith({ ...stale, ...preserved }, { ...desired, ...preserved }),
    ).resolves.toEqual({});
    expect(sdk.updateNetwork.mock.calls[0]?.[1]).toEqual({
      ...desired,
      allowInternetAccess: true,
      rules: preserved.rules,
      egressProxy: preserved.egressProxy,
    });
  });

  it("refuses to replace a proxy whose password the API cannot return", async () => {
    await expect(
      resumeWith({
        ...stale,
        egressProxy: { address: "socks5://proxy.example:1080", username: "account" },
      }),
    ).rejects.toThrow("existing proxy password");
    expect(sdk.updateNetwork).not.toHaveBeenCalled();
  });

  it("does not report success when the update fails", async () => {
    sdk.updateNetwork.mockRejectedValueOnce(new Error("network update unavailable"));
    await expect(resumeWith(stale, desired)).rejects.toThrow("network update unavailable");
    expect(sdk.getInfo).toHaveBeenCalledTimes(2);
  });

  it.each([
    stale,
    {
      ...desired,
      rules: { "unexpected.example": [{ transform: { headers: { added: "value" } } }] },
    },
    { ...desired, egressProxy: { address: "socks5://unexpected.example:1080" } },
  ])("does not report success when the observed policy differs %j", async (observed) => {
    await expect(resumeWith(stale, observed)).rejects.toThrow("did not preserve");
  });

  it("leaves the network unmanaged when egressAllow is absent", async () => {
    sdk.getInfo.mockResolvedValue(retained(stale));
    await expect(createCloudDriver(config).resume(input)).resolves.toEqual({});
    expect(sdk.updateNetwork).not.toHaveBeenCalled();
  });

  it("restores unrestricted access when egressAllow is explicitly empty", async () => {
    sdk.getInfo
      .mockResolvedValueOnce(retained(stale, "paused"))
      .mockResolvedValueOnce(retained(stale))
      .mockResolvedValueOnce(retained({}));
    await expect(
      createCloudDriver({ ...config, provisioning: { egressAllow: [] } }).resume(input),
    ).resolves.toEqual({});
    expect(sdk.updateNetwork.mock.calls[0]?.[1]).toEqual({
      allowOut: [],
      denyOut: [],
      allowInternetAccess: true,
    });
  });

  it("replaces a legacy internet denial even when the allow and deny lists match", async () => {
    sdk.getInfo
      .mockResolvedValueOnce({ ...retained(desired, "paused"), allowInternetAccess: false })
      .mockResolvedValueOnce({ ...retained(desired), allowInternetAccess: false })
      .mockResolvedValueOnce({ ...retained(desired), allowInternetAccess: true });
    await expect(createCloudDriver(managedConfig).resume(input)).resolves.toEqual({});
    expect(sdk.updateNetwork.mock.calls[0]?.[1]).toEqual({ ...desired, allowInternetAccess: true });
  });
});
describe("cloud SDK and controller boundary", () => {
  it("renews an owned running workspace without connecting or shortening a longer deadline", async () => {
    const retained = {
      sandboxId: "retained",
      state: "running",
      metadata: { purpose: "t3-environment", account: "codex" },
    };
    sdk.getInfo
      .mockResolvedValueOnce({
        ...retained,
        endAt: DateTime.toDateUtc(DateTime.makeUnsafe("2000-01-01T00:00:00Z")),
      })
      .mockResolvedValueOnce({
        ...retained,
        endAt: DateTime.toDateUtc(DateTime.makeUnsafe("2100-01-01T00:00:00Z")),
      });
    const driver = createCloudDriver(config);
    const input = { sandboxId: "retained", providerInstanceId: "codex" };
    expect(await driver.renew(input)).toBe("running");
    expect(await driver.renew(input)).toBe("running");
    expect(sdk.setTimeout).toHaveBeenCalledExactlyOnceWith(
      "retained",
      6 * 3_600_000,
      expect.objectContaining({ apiKey: "secret-key" }),
    );
    expect(sdk.connect).not.toHaveBeenCalled();
  });
  it("observes a paused workspace without waking it or updating its timeout", async () => {
    sdk.getInfo.mockResolvedValue({
      sandboxId: "retained",
      state: "paused",
      metadata: { purpose: "t3-environment", account: "codex" },
    });
    expect(
      await createCloudDriver(config).renew({ sandboxId: "retained", providerInstanceId: "codex" }),
    ).toBe("paused");
    expect(sdk.connect).not.toHaveBeenCalled();
    expect(sdk.setTimeout).not.toHaveBeenCalled();
  });
  it("distinguishes a pause racing renewal from a missing workspace", async () => {
    sdk.getInfo
      .mockResolvedValueOnce({
        sandboxId: "retained",
        state: "running",
        endAt: DateTime.toDateUtc(DateTime.makeUnsafe("2000-01-01T00:00:00Z")),
        metadata: { purpose: "t3-environment", account: "codex" },
      })
      .mockResolvedValueOnce({
        sandboxId: "retained",
        state: "paused",
        metadata: { purpose: "t3-environment", account: "codex" },
      });
    sdk.setTimeout.mockRejectedValueOnce(new SandboxNotFoundError("not running"));
    expect(
      await createCloudDriver(config).renew({ sandboxId: "retained", providerInstanceId: "codex" }),
    ).toBe("paused");
    expect(sdk.connect).not.toHaveBeenCalled();
  });
  it("distinguishes missing workspaces from provider availability failures", async () => {
    const driver = createCloudDriver(config);
    const input = { sandboxId: "retained", providerInstanceId: "codex" };
    sdk.getInfo.mockRejectedValue(new SandboxNotFoundError("not found"));
    expect(await driver.renew(input)).toBe("missing");
    await expect(
      driver.resume({ ...input, leaseId: "retained", environmentId: "child" }),
    ).rejects.toBeInstanceOf(ProvisionedSandboxMissing);
    sdk.getInfo.mockRejectedValue(new Error("temporary provider failure"));
    await expect(driver.renew(input)).rejects.toThrow("temporary provider failure");
    expect(sdk.connect).not.toHaveBeenCalled();
    expect(sdk.setTimeout).not.toHaveBeenCalled();
  });
  it("refuses to extend another account's workspace", async () => {
    sdk.getInfo.mockResolvedValue({
      sandboxId: "retained",
      state: "running",
      metadata: { purpose: "t3-environment", account: "other" },
    });
    await expect(
      createCloudDriver(config).renew({ sandboxId: "retained", providerInstanceId: "codex" }),
    ).rejects.toThrow("ownership");
    expect(sdk.setTimeout).not.toHaveBeenCalled();
  });
  it("resumes the same E2B sandbox even with the legacy inherited kill timeout", async () => {
    const retained = {
      sandboxId: "retained",
      metadata: { purpose: "t3-environment", account: "codex" },
      lifecycle: { onTimeout: "kill" },
    };
    sdk.getInfo
      .mockResolvedValueOnce({ ...retained, state: "paused" })
      .mockResolvedValueOnce({ ...retained, state: "running" });
    sdk.connect.mockResolvedValue({ sandboxId: "retained" });
    expect(
      await createCloudDriver(config).resume({
        leaseId: "retained",
        sandboxId: "retained",
        providerInstanceId: "codex",
        environmentId: "child",
      }),
    ).toEqual({});
    expect(sdk.connect).toHaveBeenCalledWith(
      "retained",
      expect.objectContaining({ timeoutMs: 6 * 3_600_000 }),
    );
  });
  it("waits for and retries E2B when it cannot place a long-paused sandbox", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const retained = {
        sandboxId: "retained",
        metadata: { purpose: "t3-environment", account: "codex" },
      };
      sdk.getInfo
        .mockResolvedValueOnce({ ...retained, state: "paused" })
        .mockResolvedValueOnce({ ...retained, state: "running" });
      sdk.connect
        .mockRejectedValueOnce(
          Object.assign(
            new SandboxError(
              "504: Failed to place sandbox: placement timed out after 2 attempt(s), please retry",
            ),
            { statusCode: 504 },
          ),
        )
        .mockResolvedValueOnce({ sandboxId: "retained" });
      const retries: unknown[] = [];
      const resumed = createCloudDriver(config, (retry) => retries.push(retry)).resume({
        leaseId: "retained",
        sandboxId: "retained",
        providerInstanceId: "codex",
        environmentId: "child",
      });
      const [value] = await Promise.all([resumed, vi.runAllTimersAsync()]);
      expect(value).toEqual({});
      expect(sdk.connect.mock.calls.map(([, options]) => options.requestTimeoutMs)).toEqual([
        80_000, 80_000,
      ]);
      expect(retries).toEqual([
        {
          sandboxId: "retained",
          attempt: 1,
          code: "http_504",
          message:
            "504: Failed to place sandbox: placement timed out after 2 attempt(s), please retry",
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("refuses a provisioned sandbox owned by another account", async () => {
    sdk.getInfo.mockResolvedValue({
      sandboxId: "retained",
      state: "paused",
      metadata: { purpose: "t3-environment", account: "other" },
    });
    await expect(
      createCloudDriver(config).resume({
        leaseId: "retained",
        sandboxId: "retained",
        providerInstanceId: "codex",
        environmentId: "child",
      }),
    ).rejects.toThrow("ownership");
    expect(sdk.connect).not.toHaveBeenCalled();
  });
  it("does not report a resumed sandbox until it is running", async () => {
    sdk.getInfo.mockResolvedValue({
      sandboxId: "retained",
      state: "paused",
      metadata: { purpose: "t3-environment", account: "codex" },
    });
    await expect(
      createCloudDriver(config).resume({
        leaseId: "retained",
        sandboxId: "retained",
        providerInstanceId: "codex",
        environmentId: "child",
      }),
    ).rejects.toThrow("did not resume");
  });
  it("observes paused E2B and Namespace without any controller HTTP or resume", async () => {
    const http = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP"));
    sdk.getInfo.mockResolvedValue(info("paused", "target"));
    sdk.fetch.mockResolvedValue({ devbox: { id: "devbox", volumeName: "volume" }, instanceId: "" });
    const driver = createCloudDriver(config);
    expect(await driver.observe(target)).toEqual({ kind: "stopped" });
    expect(
      await driver.observe({
        ...target,
        machine: {
          provider: "namespace",
          name: "name",
          devboxId: "devbox",
          volumeName: "volume",
          region: "region",
        },
      }),
    ).toEqual({ kind: "stopped" });
    expect(http).not.toHaveBeenCalled();
    expect(sdk.connect).not.toHaveBeenCalled();
    expect(sdk.describe).not.toHaveBeenCalled();
  });
  it("refuses a changed owner or storage policy", async () => {
    const driver = createCloudDriver(config);
    for (const observation of [
      { ...info("paused", "target"), metadata: { owner: "other" } },
      { ...info("paused", "target"), lifecycle: { onTimeout: "kill" } },
    ]) {
      sdk.getInfo.mockResolvedValue(observation);
      await expect(driver.observe(target)).rejects.toThrow("ownership or persistence");
    }
    expect(sdk.connect).not.toHaveBeenCalled();
  });
  it("refuses unsupported old controllers without sending stop", async () => {
    sdk.getInfo.mockResolvedValue(info("running"));
    const http = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 401 }));
    expect(await createCloudDriver(config).stop(target, "target")).toEqual({
      kind: "refused",
      reason: "unsupported",
    });
    expect(http).toHaveBeenCalledTimes(1);
    expect(String(http.mock.calls[0]?.[0])).toContain("/capabilities");
    expect(http.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
  it("the HTTP boundary refuses a broker that became paused", async () => {
    sdk.getInfo.mockResolvedValue(info("paused"));
    const http = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP"));
    await expect(createCloudDriver(config).stop(target, "target")).rejects.toThrow(
      "Controller is paused",
    );
    expect(http).not.toHaveBeenCalled();
  });
  it("passes the observed instance to protocol2 stop and decodes the refusal", async () => {
    sdk.getInfo.mockResolvedValue(info("running"));
    const http = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ protocol: 2, manualStop: true }))
      .mockResolvedValueOnce(Response.json({ kind: "refused", reason: "busy" }));
    expect(await createCloudDriver(config).stop(target, "observed-instance")).toEqual({
      kind: "refused",
      reason: "busy",
    });
    expect(http.mock.calls[1]?.[1]?.body).toBe('{"instanceId":"observed-instance"}');
  });

  it("reports missing when E2B no longer has the sandbox", async () => {
    sdk.pause.mockRejectedValue(new SandboxNotFoundError("Sandbox target not found"));
    expect(await createCloudDriver(config).pause({ sandboxId: "target" })).toBe("missing");
  });

  it("does not classify untyped pause errors as missing", async () => {
    sdk.pause.mockRejectedValue(new Error("proxy status 404"));
    await expect(createCloudDriver(config).pause({ sandboxId: "target" })).rejects.toThrow(
      "proxy status 404",
    );
  });

  it("pauses a running E2B sandbox by id without killing it", async () => {
    sdk.pause.mockResolvedValue(true);
    expect(await createCloudDriver(config).pause({ sandboxId: "target" })).toBeUndefined();
    expect(sdk.pause.mock.calls.map(([sandboxId]) => sandboxId)).toEqual(["target"]);
    expect(sdk.connect.mock.calls).toEqual([]);
    expect(sdk.kill.mock.calls).toEqual([]);
  });

  it("pauses a sandbox from its disk alone only when asked to drop its memory", async () => {
    sdk.pause.mockResolvedValue(true);
    await createCloudDriver(config).pause({ sandboxId: "target" });
    await createCloudDriver(config).pause({ sandboxId: "target", keepMemory: false });
    expect(sdk.pause.mock.calls.map(([, opts]) => opts?.keepMemory)).toEqual([undefined, false]);
  });

  it("pauses an already paused sandbox without waking it", async () => {
    sdk.pause.mockResolvedValue(false);
    sdk.getInfo.mockResolvedValue({ sandboxId: "target", state: "paused" });
    expect(await createCloudDriver(config).pause({ sandboxId: "target" })).toBe("alreadyPaused");
    expect(sdk.pause.mock.calls.map(([sandboxId]) => sandboxId)).toEqual(["target"]);
    expect(sdk.getInfo.mock.calls.map(([sandboxId]) => sandboxId)).toEqual(["target"]);
    expect(sdk.connect.mock.calls).toEqual([]);
  });

  it("does not report a pause E2B refused while another connect resumes the sandbox", async () => {
    sdk.pause.mockResolvedValue(false);
    sdk.getInfo.mockResolvedValue({ sandboxId: "target", state: "running" });
    await expect(createCloudDriver(config).pause({ sandboxId: "target" })).rejects.toThrow(
      "E2B did not pause sandbox target; it is running",
    );
  });

  it("disposes a paused sandbox by id without waking it", async () => {
    sdk.getInfo.mockResolvedValue({
      sandboxId: "retained",
      state: "paused",
      metadata: { purpose: "t3-environment", account: "codex" },
    });
    sdk.kill.mockResolvedValue(true);
    expect(await createCloudDriver(config).dispose({ sandboxId: "retained" })).toBeUndefined();
    expect(sdk.kill.mock.calls.map(([sandboxId]) => sandboxId)).toEqual(["retained"]);
    expect(sdk.connect.mock.calls).toEqual([]);
  });

  it("disposes a sandbox E2B no longer has", async () => {
    sdk.getInfo.mockResolvedValue({
      sandboxId: "retained",
      state: "running",
      metadata: { purpose: "t3-environment", account: "codex" },
    });
    sdk.kill.mockResolvedValue(false);
    expect(await createCloudDriver(config).dispose({ sandboxId: "retained" })).toBeUndefined();
    expect(sdk.kill.mock.calls.map(([sandboxId]) => sandboxId)).toEqual(["retained"]);

    sdk.getInfo.mockRejectedValue(new SandboxNotFoundError("Sandbox retained not found"));
    expect(await createCloudDriver(config).dispose({ sandboxId: "retained" })).toBeUndefined();
    expect(sdk.kill.mock.calls.map(([sandboxId]) => sandboxId)).toEqual(["retained"]);
  });
});

it("loads local Namespace credentials lazily and retries after a failed load", async () => {
  const driver = createCloudDriver(config);
  expect(sdk.loadUserToken).not.toHaveBeenCalled();
  const namespaceTarget = {
    ...target,
    machine: {
      provider: "namespace" as const,
      name: "name",
      devboxId: "devbox",
      volumeName: "volume",
      region: "region",
    },
  };
  sdk.loadUserToken.mockRejectedValueOnce(new Error("not logged in"));
  await expect(driver.observe(namespaceTarget)).rejects.toThrow("not logged in");
  sdk.fetch.mockResolvedValue({ devbox: { id: "devbox", volumeName: "volume" }, instanceId: "" });
  await expect(driver.observe(namespaceTarget)).resolves.toEqual({ kind: "stopped" });
  expect(sdk.issueToken).toHaveBeenCalledWith(60_000, undefined);
  expect(sdk.fromBearerToken).not.toHaveBeenCalled();
});

it("uses configured Namespace credentials without loading the local nsc session", async () => {
  sdk.fetch.mockResolvedValue({ devbox: { id: "devbox", volumeName: "volume" }, instanceId: "" });
  const driver = createCloudDriver({ ...config, namespaceToken: "configured-token" });
  await expect(
    driver.observe({
      ...target,
      machine: {
        provider: "namespace",
        name: "name",
        devboxId: "devbox",
        volumeName: "volume",
        region: "region",
      },
    }),
  ).resolves.toEqual({ kind: "stopped" });
  expect(sdk.fromBearerToken).toHaveBeenCalledWith("configured-token");
  expect(sdk.loadUserToken).not.toHaveBeenCalled();
});
