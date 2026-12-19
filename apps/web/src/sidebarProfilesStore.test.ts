import { expect, it, vi } from "vite-plus/test";
import {
  decodeSidebarProfiles,
  resolveSidebarProfileScopeMode,
  selectSidebarProfile,
  useSidebarProfilesStore,
  type SidebarProfile,
} from "./sidebarProfilesStore";
import { useUiStateStore } from "./uiStateStore";

const work: SidebarProfile = { id: "work", name: "Work", color: "blue", projectKeys: ["api"] };

it("recovers valid profiles without restoring duplicate entries, invalid keys or stale selections", () => {
  const raw = JSON.stringify({
    profiles: [
      null,
      { id: "broken", name: " " },
      { ...work, color: "unknown", projectKeys: [" api ", null, "", 5, "api"] },
      work,
    ],
    activeProfileId: "broken",
  });
  expect(decodeSidebarProfiles(raw)).toEqual({
    profiles: [{ ...work, color: "gray" }],
    activeProfileId: null,
  });
  expect(decodeSidebarProfiles("{")).toEqual({ profiles: [], activeProfileId: null });
});

it("persists membership and selection together, leaving edit requests in memory", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: { setItem: (key: string, value: string) => storage.set(key, value) },
  });
  using stack = new DisposableStack();
  stack.defer(() => vi.unstubAllGlobals());
  const profiles = useSidebarProfilesStore.getState();
  stack.defer(() => useSidebarProfilesStore.setState(profiles, true));
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const profile = profiles.createProfile(["api"]);
  profiles.requestEditProfile(profile.id);
  profiles.updateProfile(profile.id, {
    name: " Work ",
    color: "blue",
    projectKeys: ["api", "web"],
  });
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(["api", "web"]);
  const raw = storage.get("t3code:sidebar-profiles:v1")!;
  expect(JSON.parse(raw)).not.toHaveProperty("pendingEditProfileId");
  expect(decodeSidebarProfiles(raw)).toEqual({
    profiles: [{ ...work, id: profile.id, projectKeys: ["api", "web"] }],
    activeProfileId: profile.id,
  });
  selectSidebarProfile(null);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  selectSidebarProfile(profile.id);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(["api", "web"]);
  profiles.deleteProfile(profile.id);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  expect(useSidebarProfilesStore.getState().activeProfileId).toBeNull();
});

it("keeps unavailable profiles scoped until a route reveal leaves the profile", () => {
  const base = { activeProfile: null, scopedProjectKeys: null, revealWidensScope: false };
  expect(resolveSidebarProfileScopeMode(base).kind).toBe("all");
  expect(
    resolveSidebarProfileScopeMode({ ...base, scopedProjectKeys: new Set(["local:api"]) }).kind,
  ).toBe("ad-hoc-scope");
  expect(
    resolveSidebarProfileScopeMode({ ...base, activeProfile: { ...work, projectKeys: [] } }).kind,
  ).toBe("empty-profile");
  expect(resolveSidebarProfileScopeMode({ ...base, activeProfile: work })).toEqual({
    kind: "profile",
    profile: work,
  });
  expect(
    resolveSidebarProfileScopeMode({ ...base, activeProfile: work, revealWidensScope: true }).kind,
  ).toBe("all");
});
