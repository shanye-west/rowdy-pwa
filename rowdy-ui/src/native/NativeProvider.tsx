import { App as CapacitorApp } from '@capacitor/app';
import { useEffect, type ReactNode } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useTournamentContext } from '../contexts/TournamentContext';
import { useTournamentData } from '../hooks/useTournamentData';
import { snapshotForSave } from './snapshotPolicy';
import { isNative } from './platform';
import { nativeTask, RowdyNative } from './standings';
import { watchSnapshot } from './watchSnapshot';
import { NativeData } from './nativeData';
export function NativeProvider({ children }: { children: ReactNode }) {
  return isNative() ? <NativeSession>{children}</NativeSession> : children;
}
function NativeSession({ children }: { children: ReactNode }) {
  const { user, loading: authLoading } = useAuth();
  const { tournament, loading } = useTournamentContext();
  const data = useTournamentData({ prefetchedTournament: tournament, preferDenormalizedTotals: false });
  const context = user && tournament ? `${user.uid}:${tournament.id}` : '';
  useEffect(() => {
    if (authLoading || (user && loading)) return;
    void nativeTask(() => RowdyNative.setContext({ context })).catch(console.error);
  }, [context, authLoading, loading, user]);
  useEffect(() => {
    if (authLoading || loading || !context || !tournament || data.loading || !data.standingsUpdatedAt || data.tournament?.id !== tournament.id) return;
    const snapshot = snapshotForSave(data, tournament.id);
    if (!snapshot) return;
    void nativeTask(async () => {
      await RowdyNative.save({ context, snapshot });
      await RowdyNative.saveWatch({ context, snapshot: watchSnapshot(data, snapshot) });
    }).catch(console.error);
  }, [context, authLoading, loading, tournament, data]);
  useEffect(() => {
    const go = (path: string) => {
      history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate'));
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
