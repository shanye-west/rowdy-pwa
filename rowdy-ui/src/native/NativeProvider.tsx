import { App as CapacitorApp } from '@capacitor/app';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { buildBoard, buildMyMatches, buildTeeTimeReminders, buildWidgetData, pickMyMatch } from './widgetData';
import { NATIVE_PREFS_EVENT, teeTimeRemindersEnabled } from './nativePush';
import { useAuth } from '../contexts/AuthContext';
import { useTournamentContext } from '../contexts/TournamentContext';
import { useTournamentData } from '../hooks/useTournamentData';
import { snapshotForSave } from './snapshotPolicy';
import { isNative } from './platform';
import { nativeTask, RowdyNative } from './standings';
import { watchSnapshot } from './watchSnapshot';
import { NativeData } from './nativeData';
function navigate(path: string) {
  history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate'));
}
export function NativeProvider({ children }: { children: ReactNode }) {
  return isNative() ? <NativeSession>{children}</NativeSession> : children;
}
function NativeSession({ children }: { children: ReactNode }) {
  const { user, player, loading: authLoading } = useAuth();
  const { tournament, loading, players, ensurePlayers } = useTournamentContext();
  const data = useTournamentData({ prefetchedTournament: tournament, preferDenormalizedTotals: false });
  const context = user && tournament ? `${user.uid}:${tournament.id}` : '';
  useEffect(() => {
    if (authLoading || (user && loading)) return;
    void nativeTask(() => RowdyNative.setContext({ context })).catch(console.error);
  }, [context, authLoading, loading, user]);
  // Names for every player in a match (widgets: my match, Round Board, Follow).
  const playerId = player?.id ?? null;
  const matchPlayerIds = useMemo(() => {
    const out = new Set<string>();
    for (const matches of Object.values(data.matchesByRound)) {
      for (const m of matches) {
        for (const p of [...(m.teamAPlayers ?? []), ...(m.teamBPlayers ?? [])]) if (p.playerId) out.add(p.playerId);
      }
    }
    return [...out].sort();
  }, [data.matchesByRound]);
  useEffect(() => { if (matchPlayerIds.length) ensurePlayers(matchPlayerIds); }, [matchPlayerIds, ensurePlayers]);
  const myMatches = useMemo(
    () => (playerId && tournament && data.tournament?.id === tournament.id
      ? buildMyMatches({ tournament, rounds: data.rounds, matchesByRound: data.matchesByRound }, playerId, players)
      : []),
    [playerId, tournament, data.tournament, data.rounds, data.matchesByRound, players]
  );
  const board = useMemo(
    () => (tournament && data.tournament?.id === tournament.id
      ? buildBoard({ tournament, rounds: data.rounds, matchesByRound: data.matchesByRound }, players)
      : undefined),
    [tournament, data.tournament, data.rounds, data.matchesByRound, players]
  );

  useEffect(() => {
    if (authLoading || loading || !context || !tournament || data.loading || !data.standingsUpdatedAt || data.tournament?.id !== tournament.id) return;
    const snapshot = snapshotForSave(data, tournament.id);
    if (!snapshot) return;
    const live = {
      liveA: data.stats.teamAConfirmed + data.stats.teamAPending,
      liveB: data.stats.teamBConfirmed + data.stats.teamBPending,
    };
    void nativeTask(async () => {
      await RowdyNative.save({ context, snapshot });
      await RowdyNative.saveWatch({ context, snapshot: watchSnapshot(data, snapshot) });
      await RowdyNative.saveWidget({ context, data: buildWidgetData(tournament, snapshot, live, myMatches, board, playerId) });
    }).catch(console.error);
  }, [context, authLoading, loading, tournament, data, myMatches, board, playerId]);

  // Tee-time reminders: reschedule whenever my matches or the preference change.
  const [prefsVersion, setPrefsVersion] = useState(0);
  useEffect(() => {
    const bump = () => setPrefsVersion((v) => v + 1);
    window.addEventListener(NATIVE_PREFS_EVENT, bump);
    return () => window.removeEventListener(NATIVE_PREFS_EVENT, bump);
  }, []);
  const lastReminders = useRef<string | null>(null);
  useEffect(() => {
    if (authLoading || !context) { lastReminders.current = null; return; }
    const reminders = teeTimeRemindersEnabled() ? buildTeeTimeReminders(myMatches, Date.now()) : [];
    const key = `${context}|${JSON.stringify(reminders)}`;
    if (key === lastReminders.current) return;
    lastReminders.current = key;
    void nativeTask(() => RowdyNative.setTeeTimeReminders({ reminders })).catch(console.error);
  }, [myMatches, prefsVersion, context, authLoading]);
  // "/my-match" (quick action, notification button) resolves to the player's
  // live or next match. On a cold launch the matches aren't loaded yet, so the
  // request waits for them (or gives up and shows Home).
  const [wantsMyMatch, setWantsMyMatch] = useState(false);
  const myMatchesReady = !authLoading && !loading && !data.loading && !!tournament && data.tournament?.id === tournament.id;
  useEffect(() => {
    if (!wantsMyMatch) return;
    const settle = (path: string) => { setWantsMyMatch(false); navigate(path); };
    if (!authLoading && !user) return settle('/');
    if (myMatchesReady) {
      const match = pickMyMatch(myMatches);
      return settle(match ? `/match/${match.matchId}` : '/');
    }
    const timer = setTimeout(() => settle('/'), 8000);
    return () => clearTimeout(timer);
  }, [wantsMyMatch, myMatchesReady, myMatches, user, authLoading]);

  useEffect(() => {
    const go = (path: string) => {
      if (path === '/my-match') setWantsMyMatch(true);
      else navigate(path);
    };
    // rowdycup://standings (Live Activity tap) and rowdycup://<path> deep links.
    const openUrl = ({ url }: { url: string }) => {
      if (!url.startsWith('rowdycup://')) return;
      const rest = url.slice('rowdycup://'.length);
      go(rest === 'standings' || rest === '' ? '/' : `/${rest.replace(/^\/+/, '')}`);
    };
    // Notification taps: a link that arrived before we listened, then live ones.
    const openLink = ({ link }: { link: string | null }) => { if (link?.startsWith('/')) go(link); };
    void RowdyNative.takePendingLink().then(openLink).catch(console.error);
    const tap = RowdyNative.addListener('openLink', openLink);
    const listener = CapacitorApp.addListener('appUrlOpen', openUrl);
    void CapacitorApp.getLaunchUrl().then(result => { if (result) openUrl(result); });
    const click = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest('a') : null;
      if (!anchor) return;
      const url = new URL(anchor.href, location.href);
      if (url.origin === location.origin) return;
      if (url.origin === 'https://app.rowdycup.com') {
        event.preventDefault(); event.stopPropagation();
        go(url.pathname + url.search + url.hash);
        return;
      }
      if (!['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)) return;
      event.preventDefault(); event.stopPropagation();
      void RowdyNative.openExternal({ url: url.href }).catch(console.error);
    };
    document.addEventListener('click', click, true);
    return () => { document.removeEventListener('click', click, true); void listener.then(handle => handle.remove()); void tap.then(handle => handle.remove()); };
  }, []);
  return <NativeData.Provider value={data}>{children}</NativeData.Provider>;
}
