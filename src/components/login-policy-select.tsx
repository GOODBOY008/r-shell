import { useTranslation } from 'react-i18next';
import type { LoginPolicy } from '@/lib/login-policy';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

export function LoginPolicySelect({ value, onChange, manualDefault, id }: {
  value?: LoginPolicy;
  onChange: (value?: LoginPolicy) => void;
  manualDefault: boolean;
  id: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{t('sshLoginPolicy.label')}</Label>
      <Select value={value ?? 'default'} onValueChange={v => onChange(v === 'manual' || v === 'auto' ? v : undefined)}>
        <SelectTrigger id={id} className="w-full min-w-0" aria-describedby={id + '-hint'}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="default">{t('sshLoginPolicy.default', {
            policy: t(manualDefault ? 'sshLoginPolicy.manual' : 'sshLoginPolicy.auto'),
          })}</SelectItem>
          <SelectItem value="auto">{t('sshLoginPolicy.auto')}</SelectItem>
          <SelectItem value="manual">{t('sshLoginPolicy.manual')}</SelectItem>
        </SelectContent>
      </Select>
      <p id={id + '-hint'} className="text-xs text-muted-foreground">
        {t('sshLoginPolicy.hint')}
      </p>
    </div>
  );
}
