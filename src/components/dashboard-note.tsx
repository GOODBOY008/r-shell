import { Children, cloneElement, createContext, isValidElement, memo, useContext, useId, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Markdown, { type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { openUrl } from '@tauri-apps/plugin-opener';
import { toast } from 'sonner';
import type { DashboardNoteWidget } from '@/lib/dashboard-config';
import './dashboard-note.css';

function noteUrl(url: string, key: string): string {
  if (key === 'href' && url.startsWith('#')) return url;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:', ...(key === 'href' ? ['mailto:'] : [])].includes(parsed.protocol) ? parsed.href : '';
  } catch { return ''; }
}

// Only make an actual GFM checkbox editable. Use its list item's source
// offset so identical labels, code blocks, and nested lists stay distinct.
function taskAt(content: string, offset?: number) {
  if (offset === undefined) return;
  const match = /^(?:[-+*]|\d{1,9}[.)])[ \t]+\[([ xX])\](?=[ \t\r\n]|$)/.exec(content.slice(offset));
  if (!match) return;
  const index = offset + match[0].length - 2;
  const end = content.indexOf('\n', index);
  const label = content.slice(index + 2, end < 0 ? undefined : end).trim();
  return { index, label, done: match[1] !== ' ' };
}

function bindTask(children: ReactNode, label: string, toggle: () => void): ReactNode {
  return Children.map(children, child => {
    if (!isValidElement<ComponentProps<'input'>>(child)) return child;
    if (child.type === 'p') return cloneElement(child, {}, bindTask(child.props.children, label, toggle));
    if (child.type !== 'input' || child.props.type !== 'checkbox') return child;
    return cloneElement(child, { disabled: false, 'aria-label': label, onChange: toggle });
  });
}

interface NoteProps {
  widget: DashboardNoteWidget;
  onChange?: (updated: DashboardNoteWidget) => void;
}

// Stable element types preserve keyboard focus when checking off a task.
const NoteContext = createContext<NoteProps | null>(null);
function TaskList({ node, children, ...props }: React.HTMLAttributes<HTMLElement> & ExtraProps) {
  const { t } = useTranslation();
  const note = useContext(NoteContext);
  const List = node?.tagName === 'ol' ? 'ol' : 'ul';
  const tasks = node?.children.flatMap(item => {
    if (!note || item.type !== 'element' || item.tagName !== 'li') return [];
    const task = taskAt(note.widget.content, item.position?.start.offset);
    return task ? [task] : [];
  }) ?? [];
  return <>
    {tasks.length > 0 && <p className="dashboard-tasks">{t('nightShift.tasks', {
      done: tasks.filter(item => item.done).length, total: tasks.length,
    })}</p>}
    <List {...props}>{children}</List>
  </>;
}

function TaskItem({ node, children, ...props }: ComponentProps<'li'> & ExtraProps) {
  const note = useContext(NoteContext);
  const task = note && taskAt(note.widget.content, node?.position?.start.offset);
  if (!note?.onChange || !task?.label) return <li {...props}>{children}</li>;
  const { widget, onChange } = note;
  const toggle = () => {
    const { content } = widget;
    onChange({ ...widget, content: content.slice(0, task.index) + (task.done ? ' ' : 'x') + content.slice(task.index + 1) });
  };
  return <li {...props} data-complete={task.done}>{bindTask(children, task.label, toggle)}</li>;
}

export const DashboardNote = memo(function DashboardNote(props: NoteProps) {
  const { widget } = props;
  const { t } = useTranslation();
  const prefix = useId();
  if (widget.format === 'text') return <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">{widget.content}</div>;
  return <NoteContext.Provider value={props}><div className="dashboard-note text-sm leading-relaxed">
    <Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={noteUrl} remarkRehypeOptions={{ clobberPrefix: `${prefix}-`, footnoteLabel: t('dashboard.notes.footnotes'), footnoteBackLabel: t('dashboard.notes.backToContent') }} components={{
      ul: TaskList,
      ol: TaskList,
      li: TaskItem,
      h2: ({ node: _node, id, ...props }) => <h2 {...props} id={id === 'footnote-label' ? `${prefix}-footnote-label` : id} />,
      a: ({ href, children, title, id, 'aria-describedby': description, 'aria-label': label }) => href ? <a href={href} title={title} id={id} aria-label={label} aria-describedby={description === 'footnote-label' ? `${prefix}-footnote-label` : description} rel="noreferrer" onClick={event => {
        event.preventDefault();
        if (href.startsWith('#')) {
          try { document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ block: 'nearest' }); } catch { /* Invalid fragment. */ }
          return;
        }
        void openUrl(href).catch(() => toast.error(t('dashboard.notes.linkError')));
      }}>{children}</a> : <span>{children}</span>,
      img: ({ src, alt, title }) => src ? <img src={src} alt={alt ?? ''} title={title} loading="lazy" referrerPolicy="no-referrer" /> : <span>{alt}</span>,
      table: ({ children }) => <div className="overflow-auto"><table>{children}</table></div>,
    }}>{widget.content}</Markdown>
  </div></NoteContext.Provider>;
});
