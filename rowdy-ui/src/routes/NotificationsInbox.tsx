/**
 * The iPhone app's notification inbox: a full screen instead of the web
 * header dropdown. Grouped Today / Yesterday / Earlier, unread dot, swipe left
 * to delete, Read All, Clear All behind a system confirm, and a prompt row
 * when iOS notifications are off.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, BellOff, Flag, ListOrdered, MessageCircle, Ticket, TrendingUp, Trophy, type LucideIcon } from "lucide-react";
import Layout from "../components/Layout";
import { useAuth } from "../contexts/AuthContext";
import { useNotifications } from "../contexts/NotificationsContext";
import { useTournamentContext } from "../contexts/TournamentContext";
import { toDateOrNull } from "../utils";
import type { NotificationCategory, NotificationDoc } from "../types";
import { picksText } from "../native/picks";
import { haptic } from "../native/haptics";
import { openNotificationSettings } from "../native/nativePush";
import { useNativePushPermission } from "../native/useNativePushPermission";
import { IOSIcon, IOSPage, IOSRow, IOSSection } from "../native/ios/IOSList";
import { startViewTransitionSafe } from "../hooks/useViewTransition";

const CATEGORY_ICON: Record<NotificationCategory, { icon: LucideIcon; color: string }> = {
  matchResult: { icon: Flag, color: "#34c759" },
  allMatchResults: { icon: Flag, color: "#30b0c7" },
  draft: { icon: ListOrdered, color: "#af52de" },
  matchLeadChange: { icon: TrendingUp, color: "#ff9500" },
  tournament: { icon: Trophy, color: "#ffcc00" },
  sportsbook: { icon: Ticket, color: "#007aff" },
  chat: { icon: MessageCircle, color: "#34c759" },
};
const DEFAULT_ICON = { icon: Bell, color: "#8e8e93" };

/** The words to show: the app's own copy when the server sent it. */
function copyOf(n: NotificationDoc): { title: string; subtitle?: string; body: string } {
  if (n.native) return n.native;
  const picks = n.link?.startsWith("/sportsbook");
  return { title: picks ? picksText(n.title) : n.title, body: picks ? picksText(n.body) : n.body };
}

const DAY_MS = 24 * 60 * 60 * 1000;
function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Notification Center style: "now", "5m ago", "2h ago", "Yesterday", "Tuesday", "12/3/26". */
function timeLabel(date: Date | null, now: Date): string {
  if (!date) return "";
  const secs = Math.max(0, (now.getTime() - date.getTime()) / 1000);
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days === 0) {
    if (secs < 60) return "now";
    if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
    return `${Math.floor(secs / 3600)}h ago`;
  }
  if (days === 1) return "Yesterday";
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: "long" });
  return date.toLocaleDateString(undefined, { month: "numeric", day: "numeric", year: "2-digit" });
}

function groupByDay(items: NotificationDoc[], now: Date) {
  const today = startOfDay(now);
  const groups: { key: string; label: string; items: NotificationDoc[] }[] = [
    { key: "today", label: "Today", items: [] },
    { key: "yesterday", label: "Yesterday", items: [] },
    { key: "earlier", label: "Earlier", items: [] },
  ];
  for (const n of items) {
    const d = toDateOrNull(n.createdAt);
    // Just-sent docs have no server time yet: they belong in Today.
    const day = d ? startOfDay(d) : today;
    groups[day >= today ? 0 : day >= today - DAY_MS ? 1 : 2].items.push(n);
  }
  return groups.filter((g) => g.items.length > 0);
}

const ACTION_WIDTH = 88;

/**
 * Swipe left to reveal Delete; a long swipe deletes outright, like Mail.
 * `touch-action: pan-y` hands horizontal drags to us and leaves vertical
 * scrolling to the page.
 */
function SwipeToDelete({ onDelete, children }: { onDelete: () => void; children: ReactNode }) {
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const g = useRef({ x: 0, y: 0, base: 0, axis: null as "x" | "y" | null, last: 0, moved: false });

  const width = () => rowRef.current?.offsetWidth ?? 375;
  const remove = () => {
    haptic("selection");
    setRemoving(true);
    setDx(-width());
    window.setTimeout(onDelete, 180);
  };

  return (
    <div ref={rowRef} className="relative overflow-hidden" style={{ touchAction: "pan-y" }}>
      <button
        type="button"
        onClick={remove}
        aria-label="Delete notification"
        className="absolute inset-y-0 right-0 flex items-center justify-end bg-[#ff3b30] pr-5 text-[17px] text-white"
        style={{ width: Math.max(ACTION_WIDTH, -dx) }}
        tabIndex={dx < 0 ? 0 : -1}
      >
        Delete
      </button>
      <div
        className="relative bg-white"
        style={{
          transform: `translateX(${dx}px)`,
          transition: dragging ? "none" : "transform 0.25s cubic-bezier(0.2, 0.8, 0.2, 1)",
        }}
        onTouchStart={(e) => {
          const t = e.touches[0];
          g.current = { x: t.clientX, y: t.clientY, base: dx, axis: null, last: dx, moved: false };
        }}
        onTouchMove={(e) => {
          if (removing) return;
          const t = e.touches[0];
          const mx = t.clientX - g.current.x;
          const my = t.clientY - g.current.y;
          if (!g.current.axis && Math.hypot(mx, my) > 8) g.current.axis = Math.abs(mx) > Math.abs(my) ? "x" : "y";
          if (g.current.axis !== "x") return;
          g.current.moved = true;
          const next = Math.min(0, Math.max(-width(), g.current.base + mx));
          g.current.last = next;
          setDragging(true);
          setDx(next);
        }}
        onTouchEnd={() => {
          setDragging(false);
          if (g.current.axis !== "x") return;
          const end = g.current.last;
          if (end < -width() * 0.55) remove();
          else setDx(end < -ACTION_WIDTH / 2 ? -ACTION_WIDTH : 0);
        }}
        onClickCapture={(e) => {
          // A tap on an open row closes it; a swipe never counts as a tap.
          if (g.current.moved || dx !== 0) {
            e.stopPropagation();
            e.preventDefault();
            g.current.moved = false;
            setDx(0);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}

function NotificationRow({
  n,
  now,
  last,
  onOpen,
  onDelete,
}: {
  n: NotificationDoc;
  now: Date;
  last: boolean;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { icon, color } = CATEGORY_ICON[n.category] ?? DEFAULT_ICON;
  const copy = copyOf(n);
  return (
    <SwipeToDelete onDelete={onDelete}>
      <button
        type="button"
        onClick={onOpen}
        className="group flex w-full items-start gap-3 pl-1.5 text-left active:bg-[#d1d1d6]"
        aria-label={`${n.read ? "" : "Unread. "}${copy.title}. ${copy.subtitle ? `${copy.subtitle}. ` : ""}${copy.body}`}
      >
        <span className="flex w-2.5 shrink-0 justify-center pt-[22px]" aria-hidden="true">
          {!n.read && <span className="h-2.5 w-2.5 rounded-full bg-[#007aff]" />}
        </span>
        <span className="pt-3">
          <IOSIcon icon={icon} color={color} />
        </span>
        <span className={`min-w-0 flex-1 py-2.5 pr-4 ${last ? "" : "border-b-[0.5px] border-[#c6c6c8]"}`}>
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate text-[15px] font-semibold leading-5 text-black">{copy.title}</span>
            <span className="shrink-0 text-[13px] text-[#8e8e93]">{timeLabel(toDateOrNull(n.createdAt), now)}</span>
          </span>
          {copy.subtitle && <span className="block truncate text-[15px] leading-5 text-black">{copy.subtitle}</span>}
          <span className="line-clamp-3 block text-[15px] leading-5 text-[#3c3c43]/80">{copy.body}</span>
        </span>
      </button>
    </SwipeToDelete>
  );
}

export default function NotificationsInbox() {
  const { player } = useAuth();
  const { tournament } = useTournamentContext();
  const { notifications, unreadCount, markRead, markAllRead, deleteNotification, clearAll, setHistoryOpen } =
    useNotifications();
  const { permission, request } = useNativePushPermission();
  const navigate = useNavigate();

  // The full history is only listened to while this screen is open.
  useEffect(() => {
    setHistoryOpen(true);
    return () => setHistoryOpen(false);
  }, [setHistoryOpen]);

  // Tick so "5m ago" stays honest while the screen is open.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const groups = useMemo(() => groupByDay(notifications, now), [notifications, now]);

  const open = (n: NotificationDoc) => {
    if (!n.read) markRead(n.id);
    startViewTransitionSafe(() => navigate(n.link || "/"));
  };

  const confirmClear = () => {
    // window.confirm shows a native alert in the app's web view.
    if (window.confirm("Clear all notifications?\n\nThis removes them from this list on all your devices.")) {
      haptic("success");
      clearAll();
    }
  };

  return (
    <Layout title="Notifications" series={tournament?.series} showBack tournamentLogo={tournament?.tournamentLogo}>
      <IOSPage>
        {!player ? (
          <EmptyState icon={Bell} title="Not Signed In" body="Log in to see your notifications." />
        ) : (
          <>
            {permission === "prompt" && (
              <IOSSection footer="Get match results and Cup updates on your Lock Screen.">
                <IOSRow
                  icon={<IOSIcon icon={Bell} color="#ff3b30" />}
                  label="Turn On Notifications"
                  tone="action"
                  onClick={() => void request()}
                />
              </IOSSection>
            )}
            {permission === "denied" && (
              <IOSSection footer="Notifications are off for Rowdy Cup. Turn on Allow Notifications in iPhone Settings to get alerts.">
                <IOSRow
                  icon={<IOSIcon icon={BellOff} color="#8e8e93" />}
                  label="Open iPhone Settings"
                  tone="action"
                  chevron
                  onClick={() => void openNotificationSettings().catch(() => {})}
                />
              </IOSSection>
            )}

            {groups.length === 0 ? (
              <EmptyState
                icon={Bell}
                title="No Notifications"
                body="Match results, Cup updates and picks will show up here."
              />
            ) : (
              <>
                {unreadCount > 0 && (
                  <div className="flex justify-end px-8 pt-3">
                    <button
                      type="button"
                      className="text-[17px] text-primary active:opacity-40"
                      onClick={() => {
                        haptic("selection");
                        markAllRead();
                      }}
                    >
                      Mark All as Read
                    </button>
                  </div>
                )}
                {groups.map((group) => (
                  <section key={group.key} className="mt-4">
                    <h2 className="mb-1.5 px-8 text-[20px] font-bold leading-6 text-black">{group.label}</h2>
                    <div className="mx-4 overflow-hidden rounded-[10px] bg-white">
                      {group.items.map((n, i) => (
                        <NotificationRow
                          key={n.id}
                          n={n}
                          now={now}
                          last={i === group.items.length - 1}
                          onOpen={() => open(n)}
                          onDelete={() => deleteNotification(n.id)}
                        />
                      ))}
                    </div>
                  </section>
                ))}
              </>
            )}

            <IOSSection>
              <IOSRow
                label="Notification Settings"
                chevron
                onClick={() => startViewTransitionSafe(() => navigate("/settings/notifications"))}
              />
            </IOSSection>
            {notifications.length > 0 && (
              <IOSSection>
                <IOSRow label="Clear All" tone="destructive" onClick={confirmClear} />
              </IOSSection>
            )}
          </>
        )}
      </IOSPage>
    </Layout>
  );
}

function EmptyState({ icon: Icon, title, body }: { icon: LucideIcon; title: string; body: string }) {
  return (
    <div className="flex flex-col items-center px-10 pb-6 pt-20 text-center">
      <Icon className="h-14 w-14 text-[#8e8e93]" strokeWidth={1.5} aria-hidden="true" />
      <div className="mt-4 text-[22px] font-bold text-black">{title}</div>
      <p className="mt-1 text-[15px] leading-5 text-[#8e8e93]">{body}</p>
    </div>
  );
}
