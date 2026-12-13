import { useCallback, useEffect, useState } from "react";
import { isNative } from "./platform";
import { RowdyNative, type NativePushState } from "./standings";
import { enableNativePush, syncNativeDevice } from "./nativePush";

export type NativePermission = NativePushState["permission"];

/**
 * The iPhone app's notification permission, re-read whenever the app comes
 * back to the front (the player may have just changed it in iPhone Settings).
 * null while unknown, and always null outside the app.
 */
export function useNativePushPermission() {
  const [state, setState] = useState<NativePushState | null>(null);

  const refresh = useCallback(async () => {
    if (!isNative()) return;
    try {
      const next = await RowdyNative.getPush();
      setState(next);
      // Keep the server in step with a change made in iPhone Settings.
      void syncNativeDevice().catch(() => {});
    } catch {
      /* bridge unavailable: leave as unknown */
    }
  }, []);

  useEffect(() => {
    if (!isNative()) return;
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  /** Show the iOS permission sheet (only works while it's still "prompt"). */
  const request = useCallback(async () => {
    try {
      await enableNativePush();
    } finally {
      await refresh();
    }
  }, [refresh]);

  return { permission: state?.permission ?? null, state, refresh, request };
}
