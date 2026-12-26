import { RouterProvider } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { CloudBoxes } from "./cloud/CloudBoxes";
import { ProvisionCancellations } from "./cloud/ProvisionCancellations";
import { startBackgroundThreadAnnouncements } from "./components/BackgroundThreadAnnouncer";
import { startHostFreezeToasts } from "./components/HostFreezeToastCoordinator";
import { startLegacyThreadMigrationToast } from "./components/LegacyThreadMigrationToast";
import { startPermissionUpdateNotices } from "./components/PermissionUpdateNotice";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { HomeFleetHost } from "./components/home/HomeFleetHost";
import { startGuideRunNotifications } from "./components/pullRequest/guide/PullRequestGuideRunCoordinator";
import { startDesktopUpdateLaunchNotice } from "./components/sidebar/updateEverythingRun";
import { Alert, AlertTitle } from "./components/ui/alert";
import { Kbd } from "./components/ui/kbd";
import { isElectron } from "./env";
import { useStableCallback } from "./hooks/useStableCallback";
import { I18nProvider } from "./i18n/I18nProvider";
import { isMacPlatform } from "./lib/utils";
import type { AppRouter } from "./router";
import { appAtomRegistry, AppAtomRegistryProvider } from "./rpc/atomRegistry";
import { installChatRouteCommands } from "./shortcuts/chatRouteCommands";
import { installCommandPaletteCommands } from "./shortcuts/commandPaletteCommands";

function AppNotifications({ router }: { readonly router: AppRouter }) {
  const m = useStableCallback(useMessages());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep notification history and shortcut registrations across language changes.
  useEffect(() => {
    const stop = [
      installChatRouteCommands(router, m),
      installCommandPaletteCommands(router, { messages: m }),
      startBackgroundThreadAnnouncements(appAtomRegistry, router, m),
      startHostFreezeToasts(m),
      startLegacyThreadMigrationToast(m),
      startPermissionUpdateNotices(router, m),
      startGuideRunNotifications(appAtomRegistry, router, m),
    ];
    if (isElectron) stop.push(startDesktopUpdateLaunchNotice(m));
    return () => {
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [router, m]);
  return null;
}

function FullscreenExitHint() {
  const gt = useGT();
  const [visible, setVisible] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen for native window fullscreen transitions.
  useEffect(() => {
    let timer: number | undefined;
    const onGuestExit = () => onFullscreenChange(true);
    const reset = () => {
      window.clearTimeout(timer);
      document.removeEventListener("fullscreenchange", onGuestExit);
    };
    const onFullscreenChange = (fullscreen: boolean) => {
      reset();
      if (fullscreen && document.fullscreenElement?.tagName === "WEBVIEW") {
        document.addEventListener("fullscreenchange", onGuestExit);
      }
      const show = fullscreen && !document.fullscreenElement;
      setVisible(show);
      if (show) timer = window.setTimeout(() => setVisible(false), 3000);
    };
    const bridge = window.desktopBridge;
    const unsubscribe = bridge?.onWindowFullscreenStateChange?.(onFullscreenChange);
    if (bridge?.getWindowFullscreenState?.()) onFullscreenChange(true);
    return () => {
      reset();
      unsubscribe?.();
    };
  }, []);

  if (!visible) return null;
  return (
    <div
      popover="manual"
      ref={(hint) => hint?.showPopover()}
      className="pointer-events-none fixed inset-x-0 top-16 bottom-auto mx-auto overflow-visible border-0 bg-transparent p-0"
    >
      <Alert role="status" surface="glass">
        <AlertTitle>
          {gt`Exit full screen`} <Kbd>F11</Kbd>
        </AlertTitle>
      </Alert>
    </div>
  );
}

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({ router }: { readonly router: AppRouter }) {
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <AppNotifications router={router} />
        <RouterProvider router={router} />
        <ProvisionCancellations />
        <CloudBoxes />
        <HomeFleetHost />
        <ElectronBrowserHost />
        <QuitHoldOverlay />
        {isElectron && !isMacPlatform(navigator.platform) ? <FullscreenExitHint /> : null}
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
