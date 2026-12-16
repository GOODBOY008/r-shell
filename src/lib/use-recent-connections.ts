import { useEffect, useState } from 'react';
import { ConnectionStorageManager, type ConnectionData } from './connection-storage';
import { webOrigin } from './web-connection';

export type RecentConnection = Pick<ConnectionData,
  'id' | 'name' | 'host' | 'port' | 'username' | 'protocol' | 'lastConnected'
> & { webOrigin?: string };

// Keep credentials and full URLs out of menu and welcome-screen state.
function recentConnections(limit: number): RecentConnection[] {
  return ConnectionStorageManager.getRecentConnections(limit).map(connection => {
    const { id, name, host, port, username, protocol, lastConnected } = connection;
    return { id, name, host, port, username, protocol, lastConnected, webOrigin: webOrigin(connection) };
  });
}

/** Refresh the visible login after a bulk rebind or shared account edit,
 * including while the welcome screen is already mounted. */
export function useRecentConnections(limit: number) {
  const [recent, setRecent] = useState(() => recentConnections(limit));
  useEffect(() => {
    const refresh = () => setRecent(recentConnections(limit));
    window.addEventListener('rshell-connections-changed', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('rshell-connections-changed', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [limit]);
  return recent;
}
