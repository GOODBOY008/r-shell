import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Ellipsis, Pencil } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';

type Segment = { label: string; path: string };

export function FileBreadcrumbs({ segments, onNavigate, onEdit }: {
  segments: Segment[];
  onNavigate: (path: string) => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  useLayoutEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  // Leave the final segment and pencil accessible even between two open sidebars.
  const tail = Math.max(1, Math.floor((width - 66) / 94));
  const cut = Math.max(1, segments.length - tail);
  const collapsed = segments.slice(1, cut);
  const segmentButton = (item: Segment, active = false) => (
    <button
      key={item.path}
      type="button"
      className="max-w-36 truncate rounded-sm px-1 hover:bg-accent hover:text-foreground aria-[current]:text-foreground"
      title={item.path}
      aria-current={active ? 'location' : undefined}
      onClick={event => { event.stopPropagation(); onNavigate(item.path); }}
    >{item.label}</button>
  );

  return (
    <div ref={ref} dir="ltr" className="flex w-full min-w-0 items-center whitespace-nowrap text-muted-foreground">
      {segmentButton(segments[0], segments.length === 1)}
      {collapsed.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="shrink-0 p-1 hover:text-foreground" aria-label={t('fileBrowser.toolbar.ancestors')} onClick={e => e.stopPropagation()}>
              <Ellipsis className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-w-[min(24rem,80vw)] font-mono text-xs" onClick={e => e.stopPropagation()}>
            {collapsed.map(item => (
              <DropdownMenuItem
                key={item.path}
                title={item.path}
                aria-label={item.path}
                textValue={item.label}
                onSelect={() => onNavigate(item.path)}
              >
                {/* Truncate the shared prefix first. Keep the final separator
                    with the directory name, including backslashes on Windows. */}
                <span dir="ltr" className="flex w-full min-w-0 items-baseline">
                  <span className="truncate text-muted-foreground">{item.path.slice(0, -item.label.length - 1)}</span>
                  <span className="max-w-[75%] shrink-0 truncate font-medium">{item.path.slice(-item.label.length - 1)}</span>
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {segments.slice(cut).map((item, index) => (
        <div key={item.path} className="flex min-w-0 items-center last-of-type:shrink-[0.4]">
          {(index > 0 || collapsed.length > 0) && <ChevronRight className="size-3 shrink-0" />}
          {segmentButton(item, item.path === segments[segments.length - 1].path)}
        </div>
      ))}
      <button
        type="button"
        className="ml-auto flex size-6 shrink-0 items-center justify-center rounded hover:bg-accent hover:text-foreground"
        aria-label={t('fileBrowser.toolbar.editPath')}
        title={t('fileBrowser.toolbar.editPath')}
        onClick={event => { event.stopPropagation(); onEdit(); }}
      >
        <Pencil className="size-3" />
      </button>
    </div>
  );
}
