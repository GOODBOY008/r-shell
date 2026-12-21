import { useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { LoaderCircle, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { refreshSshLogin } from '@/lib/ssh-auth-flow';
import { isPasswordSavingAllowed } from '@/lib/credential-crypto';
import type { LoginActions, LoginDisplay } from '@/lib/ssh-login';
import type { TerminalTab } from '@/lib/terminal-group-types';

const button = 'h-auto min-h-8 max-w-full whitespace-normal break-words text-start';

interface Props {
  tab: TerminalTab;
  view: LoginDisplay;
  login: LoginActions;
  active: boolean;
  ownerName?: string;
  connect: () => void;
}

/** Inputs belong to the mounted round, never to the tab or layout. A new
 * round gets an empty form even when every prompt is identical. */
function LoginForm({ tab, login, view: { phase, prompt }, active }: Props) {
  const { t } = useTranslation();
  const id = useId();
  const unlock = prompt?.unlock;
  const key = prompt?.host_key;
  const retry = prompt?.kind === 'retry';
  const fields = phase === 'password'
    ? [{ prompt: t('connectionDialog.label.password'), echo: false }]
    : unlock ? [{ prompt: t('openSsh.unlock.passphrase'), echo: false }] : prompt?.prompts ?? [];
  const canRemember = unlock?.key_digest && isPasswordSavingAllowed();
  const answer = (values: string[]) => login.answer(tab.id, prompt?.id, values);
  return (
    <form className="flex min-h-28 flex-col gap-3" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      const answers = values.getAll('answer').filter((value): value is string => typeof value === 'string');
      form.reset();
      if (retry || key) answer(['yes']);
      else if (unlock) answer([answers[0] ?? '', values.has('remember') ? 'remember' : 'once']);
      else answer(answers);
    }}>
      <div className="min-h-28 space-y-3 overflow-auto p-1 empty:hidden">
        {retry && <p role="status">{t('sshLogin.retryHint')}</p>}
        {unlock && <>
          <p className="rounded-md bg-muted p-2 font-mono text-xs" dir="auto">{unlock.key_path}</p>
          {unlock.reason === 'incorrect_passphrase' && <p role="alert" className="text-destructive">{t('openSsh.unlock.incorrect')}</p>}
        </>}
        {key && <>
          <p role="alert">{t('hostKey.warning')}</p>
          <dl className="rounded-md bg-muted p-3 text-xs">
            <dt className="text-muted-foreground">{t('hostKey.fingerprint')}</dt>
            <dd className="font-mono" dir="ltr">{key.algorithm} {key.fingerprint}</dd>
            <dt className="mt-2 text-muted-foreground">{t('hostKey.recordedAt')}</dt>
            <dd>{t('hostKey.recordedAtValue', { line: key.line, file: key.file })}</dd>
          </dl>
          <p>{t('hostKey.trustHint')}</p>
        </>}
        {prompt?.name && <p className="whitespace-pre-wrap font-medium" dir="auto">{prompt.name}</p>}
        {prompt?.instructions && <p className="whitespace-pre-wrap" dir="auto">{prompt.instructions}</p>}
        {fields.map((field, index) => (
          <div key={index} className="space-y-2">
            <Label className="block whitespace-pre-wrap" dir="auto" htmlFor={id + index}>
              {field.prompt || t('sshAuthPrompt.response', { number: index + 1 })}
            </Label>
            <Input id={id + index} name="answer" type={field.echo ? 'text' : 'password'} autoFocus={active && index === 0} />
          </div>
        ))}
        {canRemember && (
          <div className="flex items-start gap-2">
            <Checkbox name="remember" id={id + 'remember'} aria-describedby={id + 'hint'} />
            <div className="space-y-1">
              <Label htmlFor={id + 'remember'}>{t('openSsh.unlock.remember')}</Label>
              <p id={id + 'hint'} className="text-xs text-muted-foreground">{t('openSsh.unlock.rememberHint')}</p>
            </div>
          </div>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" className={button} variant="outline" onClick={() => login.cancel(tab.id)}>{t('common.cancel')}</Button>
        {unlock && !unlock.managed_key_id &&
          <Button type="button" className={button} variant="secondary" onClick={() => answer([])}>{t('openSsh.unlock.skip')}</Button>}
        <Button type="submit" className={button} variant={key ? 'destructive' : 'default'}>
          {t(key ? 'hostKey.trust' : retry ? 'sshLogin.retry' : unlock ? 'openSsh.unlock.submit' : 'sshAuthPrompt.submit')}
        </Button>
      </div>
    </form>
  );
}

export function SshLoginPanel(props: Props) {
  const { t } = useTranslation();
  const { view, tab, ownerName, login, connect } = props;
  const { phase, stage, prompt } = view;
  useEffect(() => {
    if (props.active) refreshSshLogin(tab.id);
  }, [props.active, tab.id]);
  const host = prompt?.host ?? stage?.host ?? tab.host;
  const port = prompt?.port ?? stage?.port;
  const username = prompt?.username ?? stage?.username ?? tab.username;
  const endpoint = <bdi>{username}@<wbr />{host}{port && port !== 22 ? ':' + port : ''}</bdi>;
  const jump = stage?.hop_index !== undefined && stage.hop_count !== undefined && stage.hop_index < stage.hop_count - 1;
  const asking = phase === 'ask' || phase === 'password';
  const progress = phase === 'connecting' || phase === 'verifying' || phase === 'backoff';
  const busy = phase === 'busy' && !!ownerName && !!view.owner;
  const title = prompt?.unlock ? 'openSsh.unlock.title' : prompt?.host_key ? 'hostKey.changedTitle'
    : prompt?.kind === 'retry' ? 'sshLogin.rejected' : asking || busy ? 'sshAuthPrompt.title'
    : phase === 'verifying' ? 'sshLogin.verifying' : phase === 'backoff' ? 'sshLogin.backoff'
    : phase === 'connecting' ? 'app.waitingForConnection' : phase === 'failed' ? 'app.connectFailedHint'
    : phase === 'repair' ? 'app.connectionFailed' : 'sshLogin.waiting';
  return (
    <div className="flex h-full min-h-0 w-full overflow-auto bg-muted/20 p-3">
      <section className="m-auto flex max-h-full w-full min-w-0 max-w-md flex-col gap-3 rounded-lg border bg-card p-4 text-sm text-card-foreground shadow-sm [overflow-wrap:anywhere]">
        <header className="space-y-2">
          <h2 role="status" className="flex items-center gap-2 font-semibold">
            {progress ? <LoaderCircle className="size-4 shrink-0 animate-spin" /> : <ShieldCheck className="size-4 shrink-0" />}
            {t(title)}
          </h2>
          <p className="font-mono text-xs">{endpoint}</p>
          <p className="text-xs text-muted-foreground">
            {jump && t('sshLogin.hop', { number: stage.hop_index! + 1 }) + ' · '}
            {t('sshLogin.target', { target: tab.name })}
          </p>
        </header>
        {view.manualHop && <p>{t('sshLogin.manualHop', { host: view.manualHop })}</p>}
        {busy && <p>{t('sshLogin.busy', { owner: ownerName })}</p>}
        {view.detail && <p role="alert" dir="auto" className="whitespace-pre-wrap">{view.detail}</p>}
        {view.upstreamLost && <p>{t('sshLogin.upstreamLost')}</p>}
        {asking ? <LoginForm key={prompt?.id ?? 'password'} {...props} /> : (
          <div className="flex flex-wrap justify-end gap-2">
            {progress ? (
              <Button className={button} variant="outline" onClick={() => login.cancel(tab.id)}>{t('common.cancel')}</Button>
            ) : busy ? (
              <Button className={button} onClick={() => login.select(view.owner!)}>{t('sshLogin.go')}</Button>
            ) : phase === 'repair' ? (
              <Button className={button} onClick={() => login.repair(tab.id)}>{t('sshLogin.repair')}</Button>
            ) : (
              <Button className={button} onClick={connect}>{t(view.reconnect ? 'common.reconnect' : 'app.connectNow')}</Button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
