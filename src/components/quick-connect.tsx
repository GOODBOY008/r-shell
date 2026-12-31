import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Zap } from 'lucide-react';
import { ConnectionStorageManager } from '@/lib/connection-storage';
import { connectionProtocolLabel } from '@/lib/protocol-config';
import { parseSshDraft, type SshDraft } from '@/lib/quick-connect';
import { webOrigin } from '@/lib/web-connection';

export interface QuickConnectProps {
  onDraft: (destination: SshDraft) => void;
  onSaved: (id: string) => void;
}

// Project only public display fields into the chooser, never a full profile.
function destinations() {
  return ConnectionStorageManager.getConnections().map(row => ({
    id: row.id, name: row.name, protocol: connectionProtocolLabel(row),
    address: row.protocol === 'WEB' ? webOrigin(row) : row.serialDevice || row.host,
    tags: Array.isArray(row.tags) ? row.tags.join(' ') : '',
  }));
}

export function QuickConnect({ onDraft, onSaved }: QuickConnectProps) {
  const { t } = useTranslation();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<ReturnType<typeof destinations>>();
  const [text, setText] = useState('');
  const [index, setIndex] = useState(0);
  const query = text.trim().toLocaleLowerCase();
  const draft = parseSshDraft(text);
  const matches = rows?.filter(row =>
    [row.name, row.address, row.tags].some(value => value?.toLocaleLowerCase().includes(query))
  ).slice(0, 8) ?? [];
  const options = draft ? [{ id: '', name: t('welcome.newConnection'), protocol: 'SSH', address: text.trim().slice(4) }] : matches;
  function close() {
    setText('');
    setIndex(0);
    setRows(undefined);
  }
  function choose(i: number) {
    const selected = options[i];
    if (!selected) return;
    // The option prevents mouse-down blur until the click is committed.
    // Release focus on both activation paths so the next click opens the list.
    inputRef.current?.blur();
    close();
    if (draft) onDraft(draft);
    else onSaved(selected.id);
  }
  return (
    <div className="quick-connect">
      <Zap size={14} aria-hidden />
      <input ref={inputRef} role="combobox" aria-label={t('toolbar.quickConnect')} aria-controls={id}
        aria-autocomplete="list" aria-expanded={!!rows} autoComplete="off" spellCheck={false}
        aria-activedescendant={rows && options.length ? id + index : undefined}
        placeholder={t('workbench.quick')} title={t('workbench.quick')} value={text}
        onFocus={() => setRows(destinations())} onBlur={close}
        onChange={event => { setText(event.target.value); setIndex(0); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') { event.currentTarget.blur(); return; }
          if (!['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Enter') {
            if (options[index] && !event.repeat) choose(index);
          } else if (options.length) {
            const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
            setIndex(next);
            document.getElementById(id + next)?.scrollIntoView?.({ block: 'nearest' });
          }
        }} />
      {rows && <div role="listbox" id={id} aria-label={t('toolbar.quickConnect')}>
        {options.map((option, i) => (
          <div key={option.id} role="option" aria-selected={index === i} id={id + i}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(i)}>
            <span className="truncate">{option.name}</span>
            <span dir="ltr" className="truncate font-mono text-muted-foreground">{option.address}</span>
            <span className="text-info">{option.protocol}</span>
          </div>
        ))}
        {!options.length && <p className="px-3 py-2 text-muted-foreground">{t('workbench.quick')}</p>}
      </div>}
    </div>
  );
}
