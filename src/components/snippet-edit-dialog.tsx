/**
 * Snippet Edit Dialog
 *
 * Create/edit form for Quick Commands snippets: name, command (multi-line,
 * sent to the terminal as a paste), optional description and tags.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { notify } from '@/lib/notifications';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';
import { parseSnippetTemplate } from '@/lib/snippet-parameters';
import { SnippetStorageManager, parseTagInput, type CommandSnippet } from '@/lib/snippet-storage';

export interface SnippetEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Snippet to edit, or null/undefined to create a new one. */
  snippet?: CommandSnippet | null;
}

interface SnippetFormState {
  name: string;
  command: string;
  description: string;
  tags: string;
}

const emptyForm: SnippetFormState = {
  name: '',
  command: '',
  description: '',
  tags: '',
};

function formFromSnippet(snippet: CommandSnippet | null | undefined): SnippetFormState {
  if (!snippet) return emptyForm;
  return {
    name: snippet.name,
    command: snippet.command,
    description: snippet.description ?? '',
    tags: snippet.tags.join(', '),
  };
}

export function SnippetEditDialog({ open, onOpenChange, snippet }: SnippetEditDialogProps) {
  const { t } = useTranslation();
  // Undefined represents a closed dialog, null represents a new snippet.
  const source = open ? snippet ?? null : undefined;
  const [previous, setPrevious] = useState(source);
  const [form, setForm] = useState(() => formFromSnippet(source));
  const [errors, setErrors] = useState<{ name?: boolean; command?: 'required' | 'invalid' }>({});

  if (source !== previous) {
    setPrevious(source);
    if (open) {
      setForm(formFromSnippet(source));
      setErrors({});
    }
  }

  const setField = (field: keyof SnippetFormState, value: string) => {
    setForm(prev => ({ ...prev, [field]: value }));
    if (value.trim()) {
      setErrors(prev => ({ ...prev, [field]: undefined }));
    }
  };

  const handleSave = () => {
    const nameError = !form.name.trim();
    const commandError = !form.command.trim() ? 'required'
      : parseSnippetTemplate(form.command.trim()).invalid ? 'invalid' : undefined;
    if (nameError || commandError) {
      setErrors({ name: nameError || undefined, command: commandError });
      return;
    }

    const saved = SnippetStorageManager.saveSnippet({
      id: snippet?.id ?? '',
      name: form.name,
      command: form.command,
      description: form.description,
      tags: parseTagInput(form.tags),
      createdAt: snippet?.createdAt,
      usageCount: snippet?.usageCount,
      lastUsedAt: snippet?.lastUsedAt,
    });

    if (!saved) {
      // Defensive: storage-level validation failed despite the form checks.
      notify.error(t('quickCommands.dialog.saveFailed'));
      return;
    }

    notify.success(snippet ? t('quickCommands.toast.updated') : t('quickCommands.toast.created'));
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="inset-0! m-auto! translate-x-0! translate-y-0! h-fit sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {snippet ? t('quickCommands.dialog.editTitle') : t('quickCommands.dialog.newTitle')}
          </DialogTitle>
        </DialogHeader>

        <div className="grid gap-4 py-2">
          <div className="grid gap-2">
            <Label htmlFor="snippet-name">{t('quickCommands.dialog.name')}</Label>
            <Input
              id="snippet-name"
              value={form.name}
              onChange={(e) => setField('name', e.target.value)}
              placeholder={t('quickCommands.dialog.namePlaceholder')}
              aria-invalid={errors.name ? true : undefined}
              autoFocus
            />
            {errors.name && (
              <p className="text-xs text-destructive">{t('quickCommands.dialog.nameRequired')}</p>
            )}
          </div>

          <div className="grid gap-2">
            <Label htmlFor="snippet-command">{t('quickCommands.dialog.command')}</Label>
            <Textarea
              id="snippet-command"
              value={form.command}
              onChange={(e) => setField('command', e.target.value)}
              placeholder={t('quickCommands.dialog.commandPlaceholder')}
              className="min-h-24 font-mono text-xs"
              aria-invalid={errors.command ? true : undefined}
              aria-describedby="snippet-command-help"
            />
            {errors.command && (
              <p role="alert" className="text-xs text-destructive">
                {t(errors.command === 'invalid' ? 'quickCommands.parameters.invalidTemplate' : 'quickCommands.dialog.commandRequired')}
              </p>
            )}
            <p id="snippet-command-help" className="text-xs leading-relaxed text-muted-foreground">
              {t('quickCommands.dialog.commandHint')}{' '}
              {t('quickCommands.parameters.hint', {
                parameter: '{{name}}',
                example: '{{service=nginx}}',
                literal: '\\{{name}}',
              })}
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="snippet-description">{t('quickCommands.dialog.description')}</Label>
            <Input
              id="snippet-description"
              value={form.description}
              onChange={(e) => setField('description', e.target.value)}
              placeholder={t('quickCommands.dialog.descriptionPlaceholder')}
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="snippet-tags">{t('quickCommands.dialog.tags')}</Label>
            <Input
              id="snippet-tags"
              value={form.tags}
              onChange={(e) => setField('tags', e.target.value)}
              placeholder={t('quickCommands.dialog.tagsPlaceholder')}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSave}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
