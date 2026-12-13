import { isNative } from "../native/platform";
import {
  openNotificationSettings,
  setLiveActivitiesEnabled,
  setTeeTimeRemindersEnabled,
  teeTimeRemindersEnabled,
} from "../native/nativePush";
import { useNativePushPermission } from "../native/useNativePushPermission";
import { IOSIcon, IOSPage, IOSRow, IOSSection, IOSSwitch } from "../native/ios/IOSList";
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
  allMatchResults: false,
  draft: true,
};

type CategoryRow = { key: NotificationCategory; label: string; description: string; captainsOnly?: boolean };
const CATEGORIES: CategoryRow[] = [
  { key: "matchResult", label: "Your match results", description: "When your own match finishes." },
  {
    key: "allMatchResults",
    label: "All match results",
    description: "Every other match's final result too. A round can mean a dozen of these.",
  },
  {
    key: "matchLeadChange",
    label: "Live lead changes",
    description: "When the lead flips in a match. Covers every match — can be chatty.",
  },
  {
    key: "tournament",
    label: "Cup milestones",
    description: "A team takes the lead on finished matches, a round goes final, or the Cup is decided.",
  },
  {
    key: "sportsbook",
    label: pw("Sportsbook & bets", "Picks"),
    description: pw(
      "When someone challenges you, takes your bet, or a bet settles.",
      "When someone challenges you, takes your pick, or a pick settles."
    ),
  },
  { key: "draft", label: "Draft turns", description: "Captains: when it's your team's pick in a draft.", captainsOnly: true },
];

/** Categories this player should see (draft turns only for captains/co-captains). */
function visibleCategories(isCaptain: boolean): CategoryRow[] {
  return CATEGORIES.filter((c) => !c.captainsOnly || isCaptain);
}

function useIsCaptain(): boolean {
  const { player } = useAuth();
  const { tournament } = useTournamentContext();
  if (!player || !tournament) return false;
  return [tournament.teamA, tournament.teamB].some(
    (t) => t?.captainId === player.id || t?.coCaptainId === player.id
  );
}

const setNotificationPrefs = httpsCallable<{ prefs: NotificationPrefs }, { success: boolean }>(
  functions,
  "setNotificationPrefs"
);

const sendTestPush = httpsCallable<void, { accepted: number; failed: number; errors: string[]; pruned?: number }>(
  functions, "sendTestPush"
);

/** The player's per-category choices: loaded from their doc, saved via callable. */
function useNotificationPrefs() {
  const { player } = useAuth();
  const { showToast } = useToast();
  const [prefs, setPrefs] = useState<Record<NotificationCategory, boolean> | null>(null);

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

  return { prefs, toggle };
}

/** Admin-only test push, with the device self-check for diagnosing from the phone. */
function useTestPush() {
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
  return { testing, testStatus, testPush };
}

export default function NotificationSettings() {
  return isNative() ? <NativeNotificationSettings /> : <WebNotificationSettings />;
}

function WebNotificationSettings() {
  const { player } = useAuth();
  const { tournament } = useTournamentContext();
  const { pushOn, busy: pushBusy, pushUnsupported, toggle: togglePush } = usePushNotifications();
  const { prefs, toggle } = useNotificationPrefs();
  const { testing, testStatus, testPush } = useTestPush();
  const isCaptain = useIsCaptain();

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
            {visibleCategories(isCaptain).map(({ key, label, description }) => (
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

/**
 * iPhone app: a Settings-app style page. iOS owns the on/off switch (the top
 * row shows it and opens iPhone Settings), the categories below choose which
 * alerts come through, and the phone-only extras sit in their own section.
 */
function NativeNotificationSettings() {
  const { player } = useAuth();
  const { tournament } = useTournamentContext();
  const { prefs, toggle } = useNotificationPrefs();
  const { testing, testStatus, testPush } = useTestPush();
  const isCaptain = useIsCaptain();
  const { permission, state, refresh, request } = useNativePushPermission();
  const { showToast } = useToast();
  const [reminders, setReminders] = useState(teeTimeRemindersEnabled);
  const [liveBusy, setLiveBusy] = useState(false);
  // The switch shows the native value, or the player's tap until it's saved.
  const [liveOverride, setLiveOn] = useState<boolean | null>(null);
  const liveOn = liveOverride ?? state?.liveActivitiesEnabled ?? null;

  const toggleLive = async (next: boolean) => {
    if (liveBusy) return;
    setLiveBusy(true);
    setLiveOn(next);
    try {
      await setLiveActivitiesEnabled(next);
      void refresh();
    } catch {
      setLiveOn(!next);
      showToast({ message: "Couldn't save that. Try again.", variant: "error" });
    } finally {
      setLiveBusy(false);
    }
  };

  const openSettings = () => void openNotificationSettings().catch(() => {});
  const liveAllowed = state?.liveActivitiesAllowed ?? true;

  return (
    <Layout title="Notifications" series={tournament?.series} showBack tournamentLogo={tournament?.tournamentLogo}>
      <IOSPage>
        {!player ? (
          <IOSSection footer="Log in to choose which alerts you get.">
            <IOSRow label="Not Signed In" />
          </IOSSection>
        ) : (
          <>
            <IOSSection
              footer={
                permission === "denied"
                  ? "Notifications are off for Rowdy Cup. Turn on Allow Notifications in iPhone Settings to get these alerts."
                  : permission === "prompt"
                    ? "Rowdy Cup will ask iOS for permission. You can change it later in iPhone Settings."
                    : "Sounds, banners and Focus are set in iPhone Settings."
              }
            >
              {permission === "prompt" ? (
                <IOSRow
                  icon={<IOSIcon icon={Bell} color="#ff3b30" />}
                  label="Turn On Notifications"
                  tone="action"
                  onClick={() => void request()}
                />
              ) : (
                <IOSRow
                  icon={<IOSIcon icon={permission === "denied" ? BellOff : Bell} color={permission === "denied" ? "#8e8e93" : "#ff3b30"} />}
                  label="Allow Notifications"
                  value={permission === null ? "" : permission === "granted" ? "On" : "Off"}
                  chevron
                  onClick={openSettings}
                />
              )}
            </IOSSection>

            <IOSSection
              header="Alerts"
              footer="All match results and live lead changes cover every match in the Cup, so they can be chatty."
            >
              {!prefs ? (
                <IOSRow label={<span className="text-[#8e8e93]">Loading…</span>} />
              ) : (
                visibleCategories(isCaptain).map(({ key, label }) => (
                  <IOSRow
                    key={key}
                    label={label}
                    accessory={
                      <IOSSwitch checked={prefs[key]} onChange={() => toggle(key)} label={label} />
                    }
                  />
                ))
              )}
            </IOSSection>

            <IOSSection
              header="On This iPhone"
              footer={
                liveAllowed
                  ? `Live Activities put the Cup score and your own match on the Lock Screen and in the Dynamic Island while play is on. Reminders come ${REMINDER_LEAD_MINUTES} minutes before each of your tee times and can break through Focus.`
                  : "Live Activities are turned off for Rowdy Cup in iPhone Settings."
              }
            >
              <IOSRow
                label="Live Activities"
                accessory={
                  <IOSSwitch
                    checked={!!liveOn && liveAllowed}
                    onChange={(next) => void toggleLive(next)}
                    disabled={liveBusy || !liveAllowed || liveOn === null}
                    label="Live Activities"
                  />
                }
              />
              <IOSRow
                label="Tee-Time Reminders"
                accessory={
                  <IOSSwitch
                    checked={reminders}
                    onChange={(next) => {
                      setReminders(next);
                      setTeeTimeRemindersEnabled(next);
                    }}
                    label="Tee-Time Reminders"
                  />
                }
              />
            </IOSSection>

            {player.isAdmin && (
              <IOSSection
                header="Admin"
                footer={
                  testStatus ? (
                    <span role="status" className="whitespace-pre-line break-words">{testStatus}</span>
                  ) : (
                    "Sends to your own devices after 10 seconds, so you can lock the phone and watch for it."
                  )
                }
              >
                <IOSRow
                  label={testing ? "Sending…" : "Send Test Notification"}
                  tone="action"
                  onClick={() => void testPush()}
                  disabled={testing}
                />
              </IOSSection>
            )}
          </>
        )}
      </IOSPage>
    </Layout>
  );
}
