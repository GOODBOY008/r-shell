import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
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
export const SSH_AUTH_PROMPT_REJECTED_EVENT = 'ssh-auth-prompt-rejected';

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

/** The server rejected the answers sent for one round. */
export interface SshAuthPromptRejected {
  id: string;
  host: string;
  port: number;
  /** The server still offers the method, so a new round can be answered. */
  retryable: boolean;
  attempt: number;
  max_attempts: number;
}

interface RetryNotice {
  host: string;
  port: number;
  attempt: number;
  max: number;
}

const sameEndpoint = (
  notice: { host: string; port: number } | null,
  request: SshAuthPromptRequest
) => !!notice && notice.host === request.host && notice.port === request.port;

function PromptForm({ request, retry, onAnswered, onDone }: {
  request: SshAuthPromptRequest;
  /** The round before this one was rejected and may be corrected. */
  retry?: { attempt: number; max: number };
  onAnswered: (id: string) => void;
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
      // A false reply means this round already expired. Either outcome dismisses
      // only this round; the server's verdict on the answers arrives separately
      // (`ssh-auth-prompt-rejected` or `ssh-auth-prompt-closed`).
      const accepted = await invoke<boolean>('ssh_auth_respond', {
        id: request.id,
        responses: cancelled ? [] : answers,
        cancelled,
      });
      if (accepted && !cancelled) onAnswered(request.id);
      else onDone(request.id);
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
          {retry && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {t('sshAuthPrompt.retryRejected', { attempt: retry.attempt, max: retry.max })}
            </p>
          )}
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
              {sending ? t('sshAuthPrompt.verifying') : t('sshAuthPrompt.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The server closed the login: a new connection is the only way to sign in. */
function EndedDialog({ endpoint, onClose }: { endpoint?: { host: string; port: number }; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="!inset-0 !m-auto !translate-x-0 !translate-y-0 h-fit max-h-[90vh] overflow-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-8">
            <ShieldAlert className="size-5 shrink-0" />
            {t('sshAuthPrompt.endedTitle')}
          </DialogTitle>
          <DialogDescription>
            {endpoint
              ? t('sshAuthPrompt.endedDescription', {
                host: endpoint.port === 22 ? endpoint.host : `${endpoint.host}:${endpoint.port}`,
              })
              : t('sshAuthPrompt.endedDescriptionNoHost')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="mt-5">
          <Button type="button" onClick={onClose}>{t('common.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SshAuthPromptDialog() {
  const [queue, setQueue] = useState<SshAuthPromptRequest[]>([]);
  const [retry, setRetry] = useState<RetryNotice | null>(null);
  const [ended, setEnded] = useState<{ host: string; port: number } | null>(null);
  // Rounds the user already answered. A round that is still displayed when the
  // next challenge arrives has been settled by the server.
  const answered = useRef<Set<string>>(new Set());
  const drop = (id: string) => setQueue(previous => previous.filter(entry => entry.id !== id));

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
      // Subscribe to closures and verdicts first so every round we display can
      // be settled, even when it arrives in the same batch as its challenge.
      track(await main.listen<{ id: string }>(SSH_AUTH_PROMPT_CLOSED_EVENT, ({ payload }) => {
        if (disposed) return;
        answered.current.delete(payload.id);
        setQueue(previous => previous.filter(entry => entry.id !== payload.id));
      }));
      if (disposed) return;
      track(await main.listen<SshAuthPromptRejected>(SSH_AUTH_PROMPT_REJECTED_EVENT, ({ payload }) => {
        if (disposed) return;
        answered.current.delete(payload.id);
        setQueue(previous => previous.filter(entry => entry.id !== payload.id));
        if (payload.retryable) {
          // The next round reuses the dialog with the correction hint.
          setRetry({
            host: payload.host,
            port: payload.port,
            attempt: payload.attempt + 1,
            max: payload.max_attempts,
          });
        } else {
          // Nothing else will ask: explain the reconnect instead of an error page.
          setRetry(null);
          setEnded({ host: payload.host, port: payload.port });
        }
      }));
      if (disposed) return;
      track(await main.listen<SshAuthPromptRequest>(SSH_AUTH_PROMPT_EVENT, ({ payload }) => {
        if (disposed) return;
        setEnded(null);
        setQueue(previous => {
          const kept = previous.filter(entry => !answered.current.has(entry.id));
          return kept.some(entry => entry.id === payload.id) ? kept : [...kept, payload];
        });
      }));
    };
    void subscribe().catch(error => console.warn('Could not listen for SSH authentication prompts', error));
    return () => {
      disposed = true;
      stops.forEach(stop => stop());
    };
  }, []);

  const request = queue[0];
  if (!request) {
    if (!ended) return null;
    return (
      <EndedDialog
        endpoint={ended}
        onClose={() => {
          setEnded(null);
          setRetry(null);
        }}
      />
    );
  }
  const notice = retry && sameEndpoint(retry, request)
    ? { attempt: retry.attempt, max: retry.max }
    : undefined;
  return (
    <PromptForm
      key={request.id}
      request={request}
      retry={notice}
      onAnswered={id => {
        answered.current.add(id);
        setRetry(null);
      }}
      onDone={id => {
        answered.current.delete(id);
        drop(id);
      }}
    />
  );
}
