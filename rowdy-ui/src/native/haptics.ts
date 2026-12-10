import { isNative } from './platform';
import { RowdyNative } from './standings';
export type HapticKind = 'selection' | 'success' | 'queued' | 'error';
/**
 * Tactile feedback. Native: UIKit haptics. Web: navigator.vibrate (Android;
 * iOS Safari has none), with an optional pattern to keep a call site's feel.
 * Feedback must never block or fail the action that triggered it.
 */
export function haptic(kind: HapticKind, webPattern?: number | number[]) {
  if (isNative()) {
    void RowdyNative.haptic({ kind }).catch(() => {});
  } else if (typeof navigator !== 'undefined') {
    navigator.vibrate?.(webPattern ?? (kind === 'error' ? [40, 30, 40] : 10));
  }
}
