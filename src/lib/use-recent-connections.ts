import { useEffect, useState } from 'react';
import { ConnectionStorageManager } from './connection-storage';

/** Refresh the visible login after a bulk rebind or shared account edit,
 * including while the welcome screen is already mounted. */
export function useRecentConnections(limit: number) {
  const [recent, setRecent] = useState(() => ConnectionStorageManager.getRecentConnections(limit));
  useEffect(() => {
    const refresh = () => setRecent(ConnectionStorageManager.getRecentConnections(limit));
    window.addEventListener('rshell-connections-changed', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('rshell-connections-changed', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [limit]);
  return recent;
}
