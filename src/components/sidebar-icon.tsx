import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown } from 'lucide-react';
import {
  defaultSidebarIcon, resolveSidebarIcon, sidebarIconChoices, sidebarIcons, type SidebarIconId, type SidebarIconKind,
} from '@/lib/sidebar-icons';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

interface PickerProps {
  kind: SidebarIconKind;
  value?: string;
  onChange: (icon: SidebarIconId) => void;
}

export function SidebarIcon({ kind, icon, className }: { kind: SidebarIconKind; icon?: string; className?: string }) {
  const Icon = sidebarIcons[resolveSidebarIcon(kind, icon)];
  return <Icon aria-hidden="true" className={className} />;
}

function useIconLabels(kind: SidebarIconKind) {
  const { t } = useTranslation();
  const label = t(kind === 'workspace' ? 'namedWorkspaces.icon' : 'dashboard.icon');
  const name = (id: SidebarIconId) => id === defaultSidebarIcon[kind]
    ? t('sidebar.defaultIcon') : t(`sidebar.icons.${id}`);
  return { label, name };
}

function SidebarIconPicker({ kind, value, onChange }: PickerProps) {
  const { label, name } = useIconLabels(kind);
  const group = useId();
  const selected = resolveSidebarIcon(kind, value);
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span id={group} className="text-sm font-medium">{label}</span>
        <span className="text-xs text-muted-foreground" aria-live="polite">{name(selected)}</span>
      </div>
      <div role="radiogroup" aria-labelledby={group} className="grid grid-cols-6 gap-1.5">
        {sidebarIconChoices[kind].map(key => {
          const title = name(key);
          const Icon = sidebarIcons[key];
          return (
            <label key={key} title={title} className="relative">
              <input type="radio" name={group} value={key} aria-label={title} checked={key === selected}
                tabIndex={key === selected ? 0 : -1}
                onChange={() => onChange(key)} className="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0" />
              <span className="grid h-10 place-items-center rounded-md border border-transparent bg-muted/50 text-muted-foreground peer-hover:bg-accent peer-hover:text-foreground peer-checked:border-primary/50 peer-checked:bg-primary/10 peer-checked:text-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                <Icon className="size-[18px]" aria-hidden="true" />
              </span>
              {key === selected && <Check aria-hidden="true" className="absolute -top-1 -end-1 size-3.5 rounded-full bg-primary p-0.5 text-primary-foreground" strokeWidth={3} />}
            </label>
          );
        })}
      </div>
    </div>
  );
}

export function SidebarIconButton(props: PickerProps) {
  const { label, name } = useIconLabels(props.kind);
  const selected = resolveSidebarIcon(props.kind, props.value);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className="gap-1.5" title={label}
          aria-label={label} aria-description={name(selected)}>
          <SidebarIcon kind={props.kind} icon={selected} className="size-4 text-primary" />
          <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label={label} collisionPadding={12}
        className="max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-1.5rem)] overflow-y-auto">
        <SidebarIconPicker {...props} />
      </PopoverContent>
    </Popover>
  );
}

export function SidebarIconDialog({ name, error, onSave, onCancel, ...picker }: PickerProps & {
  name: string;
  error?: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={open => { if (!open) onCancel(); }}>
      <DialogContent className="inset-0! m-auto! h-fit max-h-[calc(100dvh-2rem)] translate-x-0! translate-y-0! overflow-auto sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('sidebar.changeIcon')}</DialogTitle>
          <DialogDescription className="flex min-w-0 items-center gap-2">
            <SidebarIcon kind={picker.kind} icon={picker.value} className="size-4 shrink-0 text-primary" />
            <span className="truncate" title={name}>{name}</span>
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); onSave(); }}>
          <SidebarIconPicker {...picker} />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
            <Button type="submit">{t('common.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
