import { isNative } from "../native/platform";
import { RowdyNative } from "../native/standings";
import { setLiveActivitiesEnabled, setTeeTimeRemindersEnabled, teeTimeRemindersEnabled } from "../native/nativePush";
import { REMINDER_LEAD_MINUTES } from "../native/widgetData";
import { useEffect, useState } from "react";
import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { Bell, BellOff } from "lucide-react";
import Layout from "../components/Layout";
import LoadingScreen from "../components/LoadingScreen";
import { Card } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { db, functions } from "../firebase";
import { useAuth } from "../contexts/AuthContext";
import { useTournamentContext } from "../contexts/TournamentContext";
import { usePushNotifications } from "../hooks/usePushNotifications";
import { getPushDiagnostics, refreshPushRegistration } from "../messaging";
import { useToast } from "../contexts/ToastContext";
import type { NotificationCategory, NotificationPrefs } from "../types";
import { pw } from "../native/picks";

/**
 * Mirror of the server defaults (functions/src/messaging/notify.ts
 * DEFAULT_NOTIFICATION_PREFS) — keep in sync. Opt-out: everything on except the
 * high-volume live lead changes, which are opt-in.
 */
const DEFAULT_PREFS: Record<NotificationCategory, boolean> = {
  chat: true,
  sportsbook: true,
  matchResult: true,
  matchLeadChange: false,
  tournament: true,
};

const CATEGORIES: { key: NotificationCategory; label: string; description: string }[] = [
  { key: "matchResult", label: "Match results", description: "When a match finishes — who won and the final margin." },
  {
    key: "matchLeadChange",
    label: "Live lead changes",
    description: "When the lead flips in a match. Covers every match — can be chatty.",
  },
  {
    key: "tournament",
    label: "Tournament milestones",
    description: "A team takes the overall lead, a round goes final, or the Cup is decided.",
  },
  { key: "chat", label: "Chat messages", description: pw("New comments and replies in match threads and the sportsbook feed.", "New comments and replies in match threads and the chat feed.") },
  { key: "sportsbook", label: pw("Sportsbook & bets", "Picks"), description: pw("When someone challenges you to a bet or takes one of yours.", "When someone challenges you to a pick or takes one of yours.") },
];

const setNotificationPrefs = httpsCallable<{ prefs: NotificationPrefs }, { success: boolean }>(
  functions,
  "setNotificationPrefs"
);

const sendTestPush = httpsCallable<void, { accepted: number; failed: number; errors: string[]; pruned?: number }>(
  functions, "sendTestPush"
);

/** iPhone app only: auto-start Lock Screen standings when a round begins. */
function LiveActivityCard() {
  const { showToast } = useToast();
  const [state, setState] = useState<{ enabled: boolean; allowed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    RowdyNative.getPush()
      .then((s) => setState({ enabled: s.liveActivitiesEnabled, allowed: s.liveActivitiesAllowed }))
      .catch(() => setState(null));
  }, []);
  if (!state) return null;
  const toggle = async () => {
    if (busy) return;
    const next = !state.enabled;
    setBusy(true);
    setState({ ...state, enabled: next });
    try {
      await setLiveActivitiesEnabled(next);
    } catch {
      setState({ ...state, enabled: !next });
      showToast({ message: "Couldn't save that. Try again.", variant: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="flex items-center justify-between gap-4 p-4">
      <div className="min-w-0 text-sm">
        <div className="font-semibold text-foreground">Live scores on Lock Screen</div>
        <p className="mt-0.5 text-muted-foreground">
          {state.allowed
            ? "The Cup score and your own match appear on your Lock Screen and Dynamic Island once play starts, update hole by hole, and clear when they're final."
            : "Live Activities are turned off for Rowdy Cup in iPhone Settings → Rowdy Cup."}
        </p>
      </div>
      <Switch
        checked={state.enabled && state.allowed}
        onCheckedChange={() => void toggle()}
        disabled={busy || !state.allowed}
        aria-label="Live scores on Lock Screen"
      />
    </Card>
  );
}

/** iPhone app only: local "you're off in 30 minutes" alerts. */
function TeeTimeRemindersCard() {
  const [enabled, setEnabled] = useState(teeTimeRemindersEnabled);
  return (
    <Card className="flex items-center justify-between gap-4 p-4">
      <div className="min-w-0 text-sm">
        <div className="font-semibold text-foreground">Tee-time reminders</div>
        <p className="mt-0.5 text-muted-foreground">
          An alert {REMINDER_LEAD_MINUTES} minutes before each of your tee times. It's time-sensitive, so it can come through Focus modes.
        </p>
      </div>
      <Switch
        checked={enabled}
        onCheckedChange={() => {
          setEnabled(!enabled);
          setTeeTimeRemindersEnabled(!enabled);
        }}
        aria-label="Tee-time reminders"
      />
    </Card>
  );
}

export default function NotificationSettings() {
  const { player } = useAuth();
  const { tournament } = useTournamentContext();
  const { pushOn, busy: pushBusy, pushUnsupported, toggle: togglePush } = usePushNotifications();
  const { showToast } = useToast();

  const [prefs, setPrefs] = useState<Record<NotificationCategory, boolean> | null>(null);
  const [testing, setTesting] = useState(false);
  const [testStatus, setTestStatus] = useState("");

  const testPush = async () => {
    if (testing) return;
    setTesting(true);
    setTestStatus("Checking this device's registration…");
    try {
      // Run the same self-heal the app does on launch, then show what it found,
      // so a failing test can be diagnosed from the phone.
      const check = await refreshPushRegistration({ force: true });
      const diag = (await getPushDiagnostics()).join("\n");
      setTestStatus(`Self-check: ${check}\nSending in 10 seconds — the alert should appear whether you stay here or go to your Home Screen.\n\n${diag}`);
      const { data } = await sendTestPush();
      setTestStatus(
        `Push service accepted ${data.accepted} device(s); ${data.failed} failed. Acceptance does not confirm the alert appeared on your phone.` +
          (data.errors.length ? ` Errors: ${data.errors.join(", ")}.` : "") +
          (data.pruned ? ` Removed ${data.pruned} dead registration(s).` : "") +
          `\n\nSelf-check: ${check}\n${diag}`
      );
    } catch (error) {
      setTestStatus(error instanceof Error ? error.message : "Test failed. Please try again.");
    } finally {
      setTesting(false);
    }
  };

  // Seed from the player doc itself (authoritative) rather than the auth context,
  // which loads prefs once at login and would go stale after a save.
  useEffect(() => {
    if (!player?.id) {
      setPrefs(null);
      return;
    }
    let cancelled = false;
    getDoc(doc(db, "players", player.id))
      .then((snap) => {
        if (cancelled) return;
        const stored = (snap.data()?.notificationPrefs ?? {}) as NotificationPrefs;
        setPrefs({ ...DEFAULT_PREFS, ...stored });
      })
      .catch(() => {
        if (!cancelled) setPrefs({ ...DEFAULT_PREFS });
      });
    return () => {
      cancelled = true;
    };
  }, [player?.id]);

  const persist = async (next: Record<NotificationCategory, boolean>) => {
    try {
      await setNotificationPrefs({ prefs: next });
    } catch {
      showToast({ message: "Couldn't save notification settings — try again.", variant: "error" });
      // Re-seed from the server so the UI reflects what's actually saved.
      if (player?.id) {
        const snap = await getDoc(doc(db, "players", player.id));
        setPrefs({ ...DEFAULT_PREFS, ...((snap.data()?.notificationPrefs ?? {}) as NotificationPrefs) });
      }
    }
  };

  const toggle = (key: NotificationCategory) => {
    // Prefs save through a callable, which can't queue offline — don't flip the
    // switch optimistically only to snap it back after a network error.
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      showToast({ message: "You're offline — settings need a connection.", variant: "error" });
      return;
    }
    setPrefs((cur) => {
      if (!cur) return cur;
      const next = { ...cur, [key]: !cur[key] };
      void persist(next); // optimistic; persist() re-seeds on failure
      return next;
    });
  };

  return (
    <Layout
      title="Notifications"
      series={tournament?.series}
      showBack
      tournamentLogo={tournament?.tournamentLogo}
    >
      {!player ? (
        <Card className="m-4 p-6 text-center text-sm text-muted-foreground">
          Log in to manage your notification settings.
        </Card>
      ) : !prefs ? (
        <LoadingScreen />
      ) : (
        <div className="mx-auto max-w-xl space-y-4 p-4">
          {/* Device master switch: enables/disables push for THIS device. The
              per-category prefs below decide WHICH alerts you want once push is on. */}
          <Card className="flex items-center justify-between gap-4 p-4">
            <div className="flex min-w-0 items-start gap-3">
              {pushOn ? (
                <Bell className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              ) : (
                <BellOff className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
              )}
              <div className="min-w-0 text-sm">
                <div className="font-semibold text-foreground">
                  All notifications {pushOn ? "on" : "off"}
                </div>
                <p className="mt-0.5 text-muted-foreground">
                  {pushUnsupported
                    ? "This device can't receive push notifications, but your choices below apply on devices that can."
                    : pushOn
                      ? "This device will receive the alerts you choose below."
                      : "Turn on to receive pushes on this device — your choices below still apply."}
                </p>
              </div>
            </div>
            <Switch
              checked={pushOn}
              onCheckedChange={() => void togglePush()}
              disabled={pushBusy || pushUnsupported}
              aria-label="Enable all notifications"
            />
          </Card>

          {isNative() && <LiveActivityCard />}
          {isNative() && <TeeTimeRemindersCard />}

          {player.isAdmin && (
            <Card className="space-y-3 p-4">
              <div className="text-sm font-semibold">Test push notifications · Admin only</div>
              <p className="text-sm text-muted-foreground">
                Sends only to devices registered to your account, regardless of category preferences.
                The test waits 10 seconds so you can leave the app and see the system notification.
              </p>
              <Button onClick={() => void testPush()} disabled={testing || pushBusy}>
                {testing ? "Sending test…" : "Send test to me"}
              </Button>
              {testStatus && <p role="status" className="text-sm text-muted-foreground whitespace-pre-line break-words">{testStatus}</p>}
            </Card>
          )}

          <Card className="divide-y divide-border/70">
            {CATEGORIES.map(({ key, label, description }) => (
              <label
                key={key}
                htmlFor={`notif-${key}`}
                className="flex cursor-pointer items-center justify-between gap-4 p-4"
              >
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-foreground">{label}</div>
                  <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
                </div>
                <Switch
                  id={`notif-${key}`}
                  checked={prefs[key]}
                  onCheckedChange={() => toggle(key)}
                  aria-label={label}
                />
              </label>
            ))}
          </Card>
        </div>
      )}
    </Layout>
  );
}
