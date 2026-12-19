import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { validSnippetValue, type SnippetTemplate } from '@/lib/snippet-parameters';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';

export type SnippetAction = 'run' | 'insert' | 'copy';

interface SnippetParametersDialogProps {
  name: string;
  action: SnippetAction;
  targetName?: string;
  template: SnippetTemplate;
  onCancel: () => void;
  onConfirm: (command: string) => void;
}

export function SnippetParametersDialog({
  name, action, targetName, template, onCancel, onConfirm,
}: SnippetParametersDialogProps) {
  const { t } = useTranslation();
  // The parent unmounts this dialog on completion, cancellation or target change.
  const [values, setValues] = useState(template.defaults);
  const valid = Array.from(template.defaults.keys()).every(key => validSnippetValue(values.get(key) ?? ''));
  const command = template.render(values);

  return (
    <Dialog open onOpenChange={open => { if (!open) onCancel(); }}>
      <DialogContent
        aria-describedby="snippet-parameter-help"
        className="inset-0! m-auto! h-fit translate-x-0! translate-y-0! grid-cols-1"
      >
        <DialogHeader className="pr-6">
          <DialogTitle className="break-all">{name}</DialogTitle>
          {targetName && (
            <p className="break-all text-sm font-medium">
              {t('quickCommands.parameters.target', { name: targetName })}
            </p>
          )}
          <p id="snippet-parameter-help" className="text-sm text-muted-foreground">
            {t('quickCommands.parameters.help')}
          </p>
        </DialogHeader>
        {Array.from(values, ([key, value], index) => {
          const id = `snippet-parameter-${index}`;
          const invalid = value !== '' && !validSnippetValue(value);
          return (
            <div key={key} className="grid min-w-0 gap-1.5">
              <Label htmlFor={id} className="break-all font-mono">{key}</Label>
              <Textarea
                id={id}
                rows={1}
                required
                autoFocus={index === 0}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                dir="ltr"
                value={value}
                aria-invalid={invalid}
                aria-describedby={invalid ? `${id}-error` : undefined}
                className="min-h-9 max-h-24 font-mono"
                onChange={event => setValues(new Map(values).set(key, event.target.value))}
              />
              {invalid && (
                <p id={`${id}-error`} className="text-xs text-destructive">
                  {t('quickCommands.parameters.invalid')}
                </p>
              )}
            </div>
          );
        })}
        <div className="grid min-w-0 gap-1.5">
          <span className="text-sm font-medium">{t('quickCommands.parameters.preview')}</span>
          <pre dir="ltr" className="max-h-40 overflow-y-auto rounded-md bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap">{command}</pre>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
          <Button className="h-auto whitespace-normal" disabled={!valid} onClick={() => { if (valid) onConfirm(command); }}>
            {t(`quickCommands.actions.${action}`)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
