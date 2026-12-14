import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';

export const SSH_AUTH_PROMPT_EVENT = 'ssh-auth-prompt';
export const SSH_AUTH_PROMPT_CLOSED_EVENT = 'ssh-auth-prompt-closed';

export interface SshAuthPromptField {
  prompt: string;
  echo: boolean;
}

export interface SshAuthPromptRequest {
  /** Opaque identifier for this one challenge round. */
  id: string;
  host: string;
  port: number;
  username: string;
  name: string;
  instructions: string;
  prompts: SshAuthPromptField[];
}

function PromptForm({ request, onDone }: {
  request: SshAuthPromptRequest;
  onDone: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [answers, setAnswers] = useState(() => request.prompts.map(() => ''));
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const endpoint = request.port === 22 ? request.host : `${request.host}:${request.port}`;

  const respond = async (cancelled: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setFailed(false);
    try {
      // A false reply means this round already expired. Either result dismisses
      // only this round, even if the same connection now has another challenge.
      await invoke<boolean>('ssh_auth_respond', {
        id: request.id,
        responses: cancelled ? [] : answers,
        cancelled,
      });
      onDone(request.id);
    } catch {
      inFlight.current = false;
      setSending(false);
      setFailed(true);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) void respond(true); }}>
      <DialogContent className="!inset-0 !m-auto !translate-x-0 !translate-y-0 h-fit max-h-[90vh] overflow-auto">
        <form onSubmit={event => { event.preventDefault(); void respond(false); }}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 pr-8">
              <ShieldCheck className="size-5 shrink-0" />
              {t('sshAuthPrompt.title')}
            </DialogTitle>
            <DialogDescription>
              {t('sshAuthPrompt.description', { host: endpoint, username: request.username })}
            </DialogDescription>
            {request.name && <p className="whitespace-pre-wrap font-medium">{request.name}</p>}
            {request.instructions && <p className="whitespace-pre-wrap">{request.instructions}</p>}
          </DialogHeader>
          <div className="my-5 space-y-3">
            {request.prompts.map((field, index) => (
              <div key={index} className="space-y-2">
                <Label className="whitespace-pre-wrap" htmlFor={`ssh-auth-answer-${index}`}>
                  {field.prompt || t('sshAuthPrompt.response', { number: index + 1 })}
                </Label>
                <Input
                  id={`ssh-auth-answer-${index}`}
                  type={field.echo ? 'text' : 'password'}
                  autoFocus={index === 0}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={sending}
                  value={answers[index]}
                  onChange={event => {
                    const value = event.target.value;
                    setAnswers(previous => previous.map((answer, i) => i === index ? value : answer));
                  }}
                />
              </div>
            ))}
          </div>
          {failed && <p role="alert" className="mb-3 text-sm text-destructive">{t('sshAuthPrompt.sendFailed')}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={sending} onClick={() => { void respond(true); }}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={sending} autoFocus={request.prompts.length === 0}>
              {t('sshAuthPrompt.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SshAuthPromptDialog() {
  const [queue, setQueue] = useState<SshAuthPromptRequest[]>([]);
  useEffect(() => {
    let disposed = false;
    const stops: Array<() => void> = [];
    const track = (unlisten: () => void) => {
      // Tauri can finish registration or reject cleanup after a window closes.
      const stop = () => { void Promise.resolve().then(unlisten).catch(() => {}); };
      if (disposed) stop();
      else stops.push(stop);
    };
    const subscribe = async () => {
      if (!isTauri()) return;
      const main = getCurrentWebviewWindow();
      if (main.label !== 'main') return;
      // Subscribe to closures first so every round we display can be dismissed.
      track(await main.listen<{ id: string }>(SSH_AUTH_PROMPT_CLOSED_EVENT, ({ payload }) => {
        if (!disposed) setQueue(previous => previous.filter(entry => entry.id !== payload.id));
      }));
      if (disposed) return;
      track(await main.listen<SshAuthPromptRequest>(SSH_AUTH_PROMPT_EVENT, ({ payload }) => {
        if (!disposed) setQueue(previous =>
          previous.some(entry => entry.id === payload.id) ? previous : [...previous, payload]
        );
      }));
    };
    void subscribe().catch(error => console.warn('Could not listen for SSH authentication prompts', error));
    return () => {
      disposed = true;
      stops.forEach(stop => stop());
    };
  }, []);

  const request = queue[0];
  if (!request) return null;
  return (
    <PromptForm
      key={request.id}
      request={request}
      onDone={id => setQueue(previous => previous.filter(entry => entry.id !== id))}
    />
  );
}
