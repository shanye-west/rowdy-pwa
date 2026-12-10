import { isNative } from "../native/platform";
import { RowdyNative } from "../native/standings";
/**
 * Best-effort unread indicator on the app icon. Unsupported browsers simply do
 * nothing. The native app shows the unread count; web shows a dot/flag.
 */
export async function syncAppBadge(hasUnread: boolean, count = hasUnread ? 1 : 0): Promise<void> {
  try {
    if (isNative()) {
      await RowdyNative.setBadge({ count: hasUnread ? Math.max(1, count) : 0 });
      return;
    }
    if (hasUnread) await navigator.setAppBadge?.();
    else await navigator.clearAppBadge?.();
  } catch { /* Badge permission/support must never interrupt the app. */ }
}
