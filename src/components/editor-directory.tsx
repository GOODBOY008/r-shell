import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { ArrowUp, FolderOpen, RefreshCw } from 'lucide-react';
import { getFileIcon, parentPath, pathJoin, type FileEntry } from '@/lib/file-entry-types';
import '@/styles/editor-directory.css';

interface EditorDirectoryProps {
  connectionId: string;
  protocol: string;
  host: string;
  filePath: string;
  connected: boolean;
  dirtyPaths: ReadonlySet<string>;
  onOpen: (path: string, name: string) => void;
}

const PAGE_SIZE = 250;

/** The editor has its own directory cursor. Browsing it must not move the
 * SSH file panel or either side of the owner's FTP/SFTP transfer window. */
export function EditorDirectory({ connectionId, protocol, host, filePath, connected, dirtyPaths, onOpen }: EditorDirectoryProps) {
  const { t } = useTranslation();
  const [request, setRequest] = useState(() => ({ path: parentPath(filePath) }));
  const [listing, setListing] = useState<{ path: string; entries: FileEntry[] }>();
  const [resolved, setResolved] = useState<typeof request>();
  const [error, setError] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const path = listing?.path ?? request.path;
  const loading = connected && resolved !== request;

  useEffect(() => {
    if (!connected) return;
    let current = true;
    const listCommand = protocol === 'SSH' ? 'list_files' : 'list_remote_files';
    void invoke<FileEntry[]>(listCommand, { connectionId, path: request.path }).then(entries => {
      if (!current) return;
      setListing({ path: request.path, entries });
      setError('');
      setResolved(request);
    }).catch(reason => {
      if (!current) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      setResolved(request);
    });
    return () => { current = false; };
  }, [connectionId, protocol, request, connected]);

  const files = useMemo(() => {
    const collator = new Intl.Collator(undefined, { numeric: true });
    return (listing?.entries ?? []).filter(item => item.name !== '.' && item.name !== '..')
      .sort((a, b) => Number(b.file_type === 'Directory') - Number(a.file_type === 'Directory') || collator.compare(a.name, b.name));
  }, [listing]);

  const visit = (next: string) => {
    if (next !== path) setLimit(PAGE_SIZE);
    setRequest({ path: next });
  };
  const disabled = !connected || loading;
  return <section className="editor-directory" aria-label={t('fileBrowser.fileList')} aria-busy={loading}>
    <div className="editor-directory-heading">
      <span className={connected ? 'bg-success' : 'bg-destructive'} aria-hidden />
      <bdi className="truncate" title={host}>{host}</bdi>
      <button type="button" title={t('filePanel.toolbar.goUp')} aria-label={t('filePanel.toolbar.goUp')}
        disabled={disabled || parentPath(path) === path} onClick={() => visit(parentPath(path))}><ArrowUp /></button>
      <button type="button" title={t('filePanel.toolbar.refresh')} aria-label={t('filePanel.toolbar.refresh')}
        disabled={disabled} onClick={() => visit(path)}><RefreshCw className={loading ? 'animate-spin' : ''} /></button>
    </div>
    <button className="editor-directory-path" type="button" disabled={disabled} title={parentPath(filePath)}
      onClick={() => visit(parentPath(filePath))}>
      <FolderOpen /><span dir="rtl"><bdi dir="ltr">{path}</bdi></span>
    </button>
    {!connected ? <p role="status">{t('fileBrowser.notConnected')}</p> : error && !loading && <p role="alert">
      {error} <button type="button" onClick={() => visit(request.path)}>{t('fileEditorView.retry')}</button>
    </p>}
    <div className="editor-directory-files" key={path}>
      {files.slice(0, limit).map(entry => {
        const fullPath = pathJoin(path, entry.name);
        const selected = fullPath === filePath;
        return <button key={entry.name} type="button" dir="ltr" title={fullPath} disabled={disabled}
          aria-current={selected ? 'page' : undefined}
          onClick={() => entry.file_type === 'File' ? onOpen(fullPath, entry.name) : visit(fullPath)}>
          {getFileIcon(entry)}
          <span className="truncate">{entry.name}</span>
          {dirtyPaths.has(fullPath) && <i aria-label={t('fileEditorView.unsaved')} />}
        </button>;
      })}
      {files.length > limit && <button type="button" onClick={() => setLimit(n => n + PAGE_SIZE)}>{t('nightShift.moreFiles')}</button>}
      {!files.length && !disabled && !error && <p>{t('filePanel.empty.emptyDirectory')}</p>}
    </div>
    <footer>{t('filePanel.statusBar.items', { count: files.length })}</footer>
  </section>;
}
