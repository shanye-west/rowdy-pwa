import { isNative } from "../native/platform";
import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation, useMatches, Outlet } from "react-router-dom";
import {
  ChevronLeft,
  Menu,
  X,
  Shield,
  Trophy,
  History,
  ClipboardList,
  LogOut,
  LogIn,
  Wifi,
  Bell,
  Download,
  Settings,
  Loader2,
  BookOpen,
  Flag,
  RefreshCw,
} from "lucide-react";
import PullToRefresh from "./PullToRefresh";
import LoadingScreen from "./LoadingScreen";
import BottomNav from "./BottomNav";
import OfflineImage from "./OfflineImage";
import { ConnectionBanner } from "./ConnectionBanner";
import { Modal, ModalActions } from "./Modal";
import { ViewTransitionLink } from "./ViewTransitionLink";
import { NotificationBell } from "./NotificationBell";
import { Snowfall } from "./Snowfall";
import { useAuth } from "../contexts/AuthContext";
import { usePushNotifications } from "../hooks/usePushNotifications";
import { useAppUpdate } from "../hooks/useAppUpdate";
import { useInstallPrompt } from "../hooks/useInstallPrompt";
import { InstallGuideModal } from "./InstallGuideModal";
import { EnableNotificationsPrompt } from "./EnableNotificationsPrompt";
import { isIOS, isStandalone } from "../messaging";
import { useTournamentContextOptional } from "../contexts/TournamentContext";
import { useOnlineStatusWithHistory } from "../hooks/useOnlineStatus";
import { useSyncFlush } from "../hooks/useSyncFlush";
import { FLUSH_SAVES_EVENT } from "../hooks/useVisibilityFlush";
import { waitForPendingWrites } from "firebase/firestore";
import { db } from "../firebase";
import { useLayout } from "../contexts/LayoutContext";
import { useViewTransitionDirection, startViewTransitionSafe } from "../hooks/useViewTransition";
import { useScrollRestoration } from "../hooks/useScrollRestoration";
import { Button } from "./ui/button";
import { useToast } from "../contexts/ToastContext";
import { BUILD_LABEL, hardRefreshToLatest, takeHardRefreshResult } from "../utils/appVersion";
import { isChristmasPath, rememberPathTheme } from "../utils/themeHint";
import { Card } from "./ui/card";

// Fallback destination for the "Rules Official" menu link when a tournament has
// NOT enabled the in-app Grok chat (tournament.rulesOfficialUseGrok). This is the
// free, shared NotebookLM notebook used for pre-round rules Q&A.
const RULES_NOTEBOOKLM_URL =
  "https://notebooklm.google.com/notebook/630e0ae9-191c-44e8-b7e2-8af132884afa";

type LayoutProps = {
  title: string;
  series?: string; // "rowdyCup" | "christmasClassic"
  showBack?: boolean;
  tournamentLogo?: string;
  children: React.ReactNode;
};

type LayoutShellProps = {
  children?: React.ReactNode;
};

/**
 * Pull-to-refresh action: check for a new app version, make sure no score is
 * still sitting in a save debounce, give queued writes a moment to reach the
 * server, then reload.
 */
async function refreshApp(): Promise<void> {
  try {
    const regs = await navigator.serviceWorker?.getRegistrations?.();
    await Promise.all((regs ?? []).map((r) => r.update().catch(() => {})));
  } catch {
    /* no SW (dev/unsupported browser) */
  }
  // Issue any debounced score saves now. Firestore persists issued writes in
  // its offline queue, so they survive the reload even if not yet synced.
  window.dispatchEvent(new Event(FLUSH_SAVES_EVENT));
  // Online, this usually settles in well under a second; offline it never
  // would, so cap the wait — queued writes replay after the reload.
  await Promise.race([
    waitForPendingWrites(db).catch(() => {}),
    new Promise((r) => setTimeout(r, 1500)),
  ]);
  window.location.reload();
}

export function LayoutShell({ children }: LayoutShellProps) {
  const navigate = useNavigate();
  const updateAvailable = useAppUpdate();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const { user, player, logout, loading: authLoading } = useAuth();
  const { pushOn, busy: pushBusy, pushUnsupported, toggle: togglePush } = usePushNotifications();
  const { canInstall, guideOpen, openGuide, closeGuide } = useInstallPrompt();
  // Offer "Install app" whenever the app isn't already installed and we can either
  // fire the native prompt (Android/Chromium) or walk an iPhone user through it.
  const showInstall = !isNative() && !isStandalone() && (canInstall || isIOS());
  const [installPromptDismissed, setInstallPromptDismissed] = useState(() => {
    try { return sessionStorage.getItem("rowdy:install-prompt-dismissed") === "1"; }
    catch { return false; }
  });
  const showIphoneInstallPrompt = !isNative() && /iphone/i.test(navigator.userAgent)
    && !isStandalone() && !installPromptDismissed;
  const dismissInstallPrompt = () => {
    setInstallPromptDismissed(true);
    try { sessionStorage.setItem("rowdy:install-prompt-dismissed", "1"); }
    catch { /* Dismissal still works for this page when storage is unavailable. */ }
  };
  const { showToast } = useToast();
  const [hardRefreshing, setHardRefreshing] = useState(false);
  const handleHardRefresh = async () => {
    setHardRefreshing(true);
    const outcome = await hardRefreshToLatest();
    if (outcome === "offline") {
      setHardRefreshing(false);
      showToast({ variant: "error", message: "Can't reach the server to check the latest build." });
    }
    // "reloading": the page is about to reload; the result is reported after.
  };
  // Report how the last hard refresh went, once, after its reload.
  useEffect(() => {
    const result = takeHardRefreshResult();
    if (result === true) showToast({ variant: "success", message: `On the latest build (${BUILD_LABEL})` });
    if (result === false) {
      showToast({
        variant: "error",
        message: `Still on an older build (${BUILD_LABEL}). Close the app fully and reopen it.`,
      });
    }
  }, [showToast]);
  const tournamentCtx = useTournamentContextOptional();
  const draftPoolCount = tournamentCtx?.tournament?.draftPool
    ? Object.keys(tournamentCtx.tournament.draftPool).length
    : 0;
  const showDraftPool = draftPoolCount > 0 && !tournamentCtx?.tournament?.hideDraftPool;
  // Side events (the optional, for-fun 9-hole games) are deliberately kept off
  // the tournament home page — the menu is their only entry point. The list is
  // denormalized onto the tournament doc by the sideEventOps callables, so this
  // costs no extra reads on any page.
  const sideEvents = (tournamentCtx?.tournament?.sideEvents ?? []).filter((e) => e && !e.hidden);
  // When true, the Rules Official menu link opens the in-app Grok chat; otherwise
  // it links out to the free NotebookLM notebook (see RULES_NOTEBOOKLM_URL).
  // Open to every roster player when the tournament flag is on. Gating on `player`
  // (signed in AND linked to a roster player) rather than just `user` mirrors the
  // server-side requirePlayer gate on the askRulesOfficial callable — so anyone who
  // sees this link can actually use it, and signed-out/unlinked visitors fall back
  // to the free NotebookLM notebook instead of hitting a dead end.
  const rulesUseGrok = !!tournamentCtx?.tournament?.rulesOfficialUseGrok && !!player;
  const { isOnline } = useOnlineStatusWithHistory();
  // Global write-queue drain state, surfaced as a reconnect banner below.
  const flushState = useSyncFlush(isOnline);
  const { config } = useLayout();
  const { title, series, showBack, tournamentLogo } = config;
  const location = useLocation();
  // Key the route Suspense by the matched leaf route (NOT the full pathname), so
  // it remounts when switching to a different route template — forcing a fresh
  // boundary that DOES show its fallback while the lazy chunk loads (an already-
  // mounted boundary is suppressed during a navigation transition, which is why
  // a slow/hanging route used to look frozen). Param-only changes (e.g.
  // /match/a → /match/b) keep the same key, so they don't remount or flash.
  const matches = useMatches();
  const routeKey = matches[matches.length - 1]?.id ?? location.pathname;

  // Track navigation direction for CSS View Transitions
  useViewTransitionDirection();
  // PUSH → top, POP → restore previous scroll position.
  useScrollRestoration();

  // Handle back navigation with view transition. startViewTransitionSafe runs
  // navigate() even when the API is unsupported or throws, so going back can
  // never be swallowed by the animation layer.
  const handleBack = () => {
    startViewTransitionSafe(() => navigate(-1));
  };

  // Turn web push on/off for this device (toast feedback + iOS guidance handled
  // by the shared hook).
  const handleTogglePush = () => {
    setMenuOpen(false);
    void togglePush();
  };

  // Open the add-to-Home-Screen guide / native install prompt.
  const handleInstall = () => {
    setMenuOpen(false);
    openGuide();
  };

  // Logout, gated behind a confirm dialog to prevent accidental taps.
  const performLogout = async () => {
    setConfirmLogout(false);
    await logout();
    setShowLogoutConfirm(true);
    setTimeout(() => setShowLogoutConfirm(false), 3000);
    navigate("/");
  };

  // Parse title to extract year (if present at start) and main name
  const { year, mainTitle } = useMemo(() => {
    const match = title.match(/^(\d{4})\s+(.+)$/);
    if (match) {
      return { year: match[1], mainTitle: match[2] };
    }
    return { year: null, mainTitle: title };
  }, [title]);

  // --- THEME ENGINE ---
  // Every loaded tournament has an explicit series, so `undefined` means the
  // page is still loading (or isn't a tournament page). While it's unknown,
  // fall back to what this path last rendered as, so a refresh of a Christmas
  // page doesn't flash navy before its tournament arrives (index.html applies
  // the same hint before first paint).
  const pathname = location.pathname;
  const isChristmas =
    series !== undefined ? series === "christmasClassic" : isChristmasPath(pathname);
  useEffect(() => {
    if (series !== undefined) rememberPathTheme(pathname, isChristmas);
  }, [series, pathname, isChristmas]);
  useEffect(() => {
    document.body.classList.toggle("theme-christmas", isChristmas);
    // The root background behind the status bar follows the theme (index.css).
    document.documentElement.classList.toggle("theme-christmas", isChristmas);
    // Keep theme-color on the same colour as the status-bar strip.
    const meta = document.querySelector('meta[name="theme-color"]');
    meta?.setAttribute("content", isChristmas ? "#00863c" : "#132448");
  }, [isChristmas]);

  // Close menu when tapping outside it (tapping the bell counts as outside, so
  // it closes the menu too). We listen on pointerdown rather than click because
  // the toggle button swaps its icon (Menu ↔ X) on open: a click landing on the
  // center icon would re-render and detach that node before the click bubbles
  // here, making a contains() check on the click target spuriously read as
  // "outside". pointerdown fires before that swap and only after the opening
  // tap, so the menu opens reliably and still closes on any genuine outside tap.
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [menuOpen]);

  // Hide the bottom tab bar on admin/login routes (they have their own navigation context).
  const hideBottomNav =
    location.pathname.startsWith("/admin") || location.pathname === "/login";
  const closeMenu = () => setMenuOpen(false);

  // Falling snow on every Christmas page except scorecards, so it never
  // competes with score entry: match cards, side-event team cards, captains'
  // match round cards, and their admin editors.
  const isScorecardPage =
    /^\/match\//.test(pathname) ||
    /^\/side-event\/[^/]+\/team\//.test(pathname) ||
    /^\/captains-match\/[^/]+\/round\//.test(pathname) ||
    /^\/admin\/t\/[^/]+\/(match\/|captains-match\/round\/)/.test(pathname);
  const showSnow = isChristmas && !isScorecardPage;

  // Simple page content - CSS View Transitions handle the animation
  const pageContent = children ?? <Outlet />;

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  return (
    <>
      {/* FIXED HEADER (+ spacer below) */}
      {/* iOS 26+/27 colours the (opaque) status bar from the background-color
          of a FIXED element at the very top edge — not the sticky header, not
          theme-color. This invisible 1px strip hands it the header colour.
          Ported from the Putt Pirates app, where it's verified on iOS 27. */}
      <div
        aria-hidden="true"
        style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          height: 1,
          backgroundColor: "var(--header-bg)",
          pointerEvents: "none",
          zIndex: 0,
        }}
      />

      <header className="app-header">
        {/* Left: Back Button (if shown) + Tournament Logo */}
        <div className="flex items-center gap-2">
          {showBack && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={handleBack}
              className="text-white/90 hover:bg-white/10 hover:text-white"
              aria-label="Go Back"
            >
              <ChevronLeft className="h-5 w-5" />
            </Button>
          )}
          <ViewTransitionLink to="/" aria-label="Home" className="flex items-center">
            <OfflineImage
              src={tournamentLogo}
              alt="Tournament Logo"
              fallbackIcon="⛳"
              fallbackSrc={
                isChristmas
                  ? "/images/rowdycup-logo-christmas.svg"
                  : "/images/rowdycup-logo.svg"
              }
              style={{ height: 40, width: 40, objectFit: "contain" }}
            />
          </ViewTransitionLink>
        </div>

        {/* Center: Tournament Title (year small on top, main title below) */}
        <div className="flex flex-1 flex-col items-center text-center leading-tight">
          {year && (
            <div className="text-[0.6rem] font-semibold uppercase tracking-[0.35em] text-white/70">
              {year}
            </div>
          )}
          <div className="text-sm font-semibold uppercase tracking-[0.22em] text-white drop-shadow-sm sm:text-base">
            {mainTitle}
          </div>
        </div>

        {/* Right: Notification bell + Hamburger Menu */}
        <div className="flex items-center justify-end gap-0.5">
          <NotificationBell />
          <div className="relative" ref={menuRef}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setMenuOpen(!menuOpen)}
              className="text-white/90 hover:bg-white/10 hover:text-white"
              aria-label="Menu"
            >
              {menuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </Button>

            {menuOpen && (
              <div
                className="absolute right-0 top-[calc(100%+0.6rem)] w-64 origin-top-right animate-menu-open"
                onClick={(e) => e.stopPropagation()}
              >
                <Card className="border border-border/60 bg-card/95 shadow-2xl backdrop-blur">
                  {!authLoading && player && (
                    <div className="px-4 py-3">
                      <div className="text-sm font-semibold text-foreground">
                        {player.displayName}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {/* The signed-in user's own email comes from Firebase Auth,
                            not the player doc (email is no longer stored there). */}
                        {user?.email || "Logged in"}
                      </div>
                      {player.isAdmin && (
                        <div className="mt-2 inline-flex rounded-full bg-primary px-2 py-0.5 text-[0.6rem] font-semibold uppercase tracking-[0.2em] text-primary-foreground">
                          Admin
                        </div>
                      )}
                    </div>
                  )}

                  {!authLoading && player && <div className="h-px bg-border/80" />}

                  <div className="space-y-1 p-2">
                    {showDraftPool && (
                      <Button asChild variant="ghost" className="w-full justify-start gap-2 text-foreground hover:bg-muted">
                        <ViewTransitionLink to="/draft" onClick={closeMenu}>
                          <ClipboardList className="h-4 w-4 text-muted-foreground" />
                          Draft Pool
                        </ViewTransitionLink>
                      </Button>
                    )}

                    {sideEvents.map((e) => (
                      <Button
                        key={e.id}
                        asChild
                        variant="ghost"
                        className="w-full justify-start gap-2 text-foreground hover:bg-muted"
                      >
                        <ViewTransitionLink to={`/side-event/${e.id}`} onClick={closeMenu}>
                          <Flag className="h-4 w-4 text-muted-foreground" />
                          {e.name}
                        </ViewTransitionLink>
                      </Button>
                    ))}

                    <Button asChild variant="ghost" className="w-full justify-start gap-2 text-foreground hover:bg-muted">
                      <ViewTransitionLink to="/leaderboard" onClick={closeMenu}>
                        <Trophy className="h-4 w-4 text-muted-foreground" />
                        Player Leaderboard
                      </ViewTransitionLink>
                    </Button>

                    <Button asChild variant="ghost" className="w-full justify-start gap-2 text-foreground hover:bg-muted">
                      <ViewTransitionLink to="/history" onClick={closeMenu}>
                        <History className="h-4 w-4 text-muted-foreground" />
                        History
                      </ViewTransitionLink>
                    </Button>

                    {/* Rules Official: admin flag picks the backend. Grok (in-app,
                        paid) is flipped on for live rounds; otherwise the free
                        NotebookLM notebook so pre-round Q&A doesn't burn API usage. */}
                    <Button asChild variant="ghost" className="w-full justify-start gap-2 text-foreground hover:bg-muted">
                      {rulesUseGrok ? (
                        <ViewTransitionLink to="/rules-official" onClick={closeMenu}>
                          <BookOpen className="h-4 w-4 text-muted-foreground" />
                          Rules Official
                        </ViewTransitionLink>
                      ) : (
                        <a href={RULES_NOTEBOOKLM_URL} target="_blank" rel="noopener noreferrer" onClick={closeMenu}>
                          <BookOpen className="h-4 w-4 text-muted-foreground" />
                          Rules Official
                        </a>
                      )}
                    </Button>

                    {showInstall && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="w-full justify-start gap-2 text-foreground hover:bg-muted"
                        onClick={handleInstall}
                      >
                        <Download className="h-4 w-4 text-muted-foreground" />
                        Install app
                      </Button>
                    )}

                    {player && !pushUnsupported && !pushOn && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="w-full justify-start gap-2 text-foreground hover:bg-muted"
                        onClick={handleTogglePush}
                        disabled={pushBusy}
                      >
                        {pushBusy ? (
                          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                        ) : (
                          <Bell className="h-4 w-4 text-muted-foreground" />
                        )}
                        {pushBusy ? "Working…" : "Enable notifications"}
                      </Button>
                    )}

                    {player && pushOn && (
                      <Button asChild variant="ghost" className="w-full justify-start gap-2 text-foreground hover:bg-muted">
                        <ViewTransitionLink to="/settings/notifications" onClick={closeMenu}>
                          <Settings className="h-4 w-4 text-muted-foreground" />
                          Notification settings
                        </ViewTransitionLink>
                      </Button>
                    )}

                    {player?.isAdmin && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-auto w-full justify-start gap-2 py-2 text-foreground hover:bg-muted"
                        onClick={() => void handleHardRefresh()}
                        disabled={hardRefreshing}
                      >
                        <RefreshCw className={`h-4 w-4 text-muted-foreground ${hardRefreshing ? "animate-spin" : ""}`} />
                        <span className="flex flex-col items-start leading-tight">
                          <span>{hardRefreshing ? "Updating…" : "Hard refresh"}</span>
                          <span className="text-[0.65rem] font-normal text-muted-foreground">Build {BUILD_LABEL}</span>
                        </span>
                      </Button>
                    )}

                    {player?.isAdmin && (
                      <Button asChild variant="ghost" className="w-full justify-start gap-2 text-foreground hover:bg-muted">
                        <ViewTransitionLink to="/admin" onClick={closeMenu}>
                          <Shield className="h-4 w-4 text-muted-foreground" />
                          Admin
                        </ViewTransitionLink>
                      </Button>
                    )}

                    {!authLoading && (
                      <>
                        {player ? (
                          <Button
                            type="button"
                            variant="ghost"
                            className="w-full justify-start gap-2 text-red-600 hover:bg-red-50 hover:text-red-700"
                            onClick={() => {
                              closeMenu();
                              setConfirmLogout(true);
                            }}
                          >
                            <LogOut className="h-4 w-4" />
                            Logout
                          </Button>
                        ) : (
                          <Button asChild variant="ghost" className="w-full justify-start gap-2 text-blue-600 hover:bg-blue-50 hover:text-blue-700">
                            <ViewTransitionLink to="/login" onClick={closeMenu}>
                              <LogIn className="h-4 w-4" />
                              Login
                            </ViewTransitionLink>
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </Card>
              </div>
            )}
          </div>
        </div>
      </header>
      <div className="app-header-spacer" aria-hidden="true" />

      {/* PULL-TO-REFRESH = reload the page. Players pull when something looks
          stale or stuck; most data is live, but a reload also re-runs the
          one-shot reads, recovers a wedged connection and picks up a new
          version. Reconnecting listeners resume from their saved position, so
          a reload re-reads only what changed (within ~30 min). */}
      <PullToRefresh onRefresh={refreshApp}>
        {/* Offline Status Banner — app-wide so every route signals offline state */}
        <ConnectionBanner isOnline={isOnline} />
        {updateAvailable && (
          <div role="status" className="flex items-center justify-center gap-3 border-b border-border bg-blue-50 px-4 py-3 text-sm">
            <span>An update is available. Reload when you’re ready.</span>
            <Button type="button" size="sm" onClick={() => window.location.reload()}>Reload</Button>
          </div>
        )}

        {showIphoneInstallPrompt && (
          <aside aria-label="Install Rowdy" className="border-b border-border bg-blue-50 px-4 py-3">
            <div className="mx-auto flex max-w-xl items-start gap-3">
              <Download aria-hidden="true" className="mt-1 h-5 w-5 shrink-0 text-blue-700" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-foreground">Add Rowdy app to your Home Screen</p>
                <p className="mt-1 text-xs text-muted-foreground">Keep scores, matches, and standings one tap away.</p>
                <Button type="button" size="sm" className="mt-2" onClick={openGuide}>Show me how</Button>
              </div>
              <Button type="button" variant="ghost" size="icon" aria-label="Dismiss installation prompt" onClick={dismissInstallPrompt}>
                <X aria-hidden="true" className="h-4 w-4" />
              </Button>
            </div>
          </aside>
        )}

        {/* Reconnect banner — reflects the real Firestore write-queue drain:
            "syncing" until every queued offline write is acknowledged by the
            server, then a brief "all synced" confirmation. */}
        {isOnline && flushState === "syncing" && (
          <div className="flex items-center justify-center gap-2 bg-emerald-500/90 px-4 py-2 text-sm font-semibold text-white shadow-sm">
            <Wifi className="h-4 w-4" />
            <span>Back online — syncing changes…</span>
          </div>
        )}
        {isOnline && flushState === "synced" && (
          <div className="flex items-center justify-center gap-2 bg-emerald-600/90 px-4 py-2 text-sm font-semibold text-white shadow-sm">
            <Wifi className="h-4 w-4" />
            <span>All changes synced ✓</span>
          </div>
        )}

        {/* Logout Confirmation Banner (auto-dismisses after 3s) */}
        {showLogoutConfirm && (
          <div className="flex items-center justify-center gap-2 bg-blue-600/90 px-4 py-2 text-sm font-semibold text-white shadow-sm">
            <LogOut className="h-4 w-4" />
            <span>You've been logged out</span>
          </div>
        )}

        <main className={`app-container${hideBottomNav ? "" : " has-bottom-nav"}`}>
          {isNative() && <ViewTransitionLink to="/native-preview" className="block text-center text-sm py-2">Native Preview</ViewTransitionLink>}
          {/* Routes are React.lazy. On a hard reload onto a lazy route there's no
              prior UI, so without a boundary the user sees a blank screen while
              the chunk downloads — this shows the spinner instead. On client
              navigation React Router runs in a transition, so the old page stays
              and this fallback does not flash (smooth View Transitions preserved). */}
          <Suspense key={routeKey} fallback={<LoadingScreen />}>
            {pageContent}
          </Suspense>
        </main>
      </PullToRefresh>

      {!hideBottomNav && <BottomNav />}
      {showSnow && <Snowfall />}

      <InstallGuideModal isOpen={guideOpen} onClose={closeGuide} />

      <EnableNotificationsPrompt />

      <Modal
        isOpen={confirmLogout}
        onClose={() => setConfirmLogout(false)}
        title="Log out?"
        ariaLabel="Confirm logout"
      >
        <p className="mb-4 text-center text-sm text-muted-foreground">
          You'll need to log back in to enter scores.
        </p>
        <ModalActions
          primaryLabel="Log Out"
          primaryClass="bg-red-600 hover:bg-red-700"
          onPrimary={performLogout}
          secondaryLabel="Cancel"
          onSecondary={() => setConfirmLogout(false)}
        />
      </Modal>
    </>
  );
}

export default function Layout({ title, series, showBack, tournamentLogo, children }: LayoutProps) {
  const { config, setConfig } = useLayout();

  useLayoutEffect(() => {
    if (title === "Loading...") {
      setConfig({
        title: config.title,
        series: config.series,
        tournamentLogo: config.tournamentLogo,
        showBack: showBack ?? config.showBack,
      });
      return;
    }
    setConfig({ title, series, showBack, tournamentLogo });
  }, [title, series, showBack, tournamentLogo, setConfig, config]);

  return <>{children}</>;
}
