import { useTranslation } from 'react-i18next';
import type { LoginPolicyChange } from '@/lib/login-policy-review';

export function LoginPolicyWarning({ changes }: { changes: readonly LoginPolicyChange[] }) {
  const { t } = useTranslation();
  return <div className="space-y-2 rounded-md border border-amber-500/60 p-3 text-sm break-words">
    <p>{t('loginPolicySync.description')}</p>
    <ul className="list-disc space-y-1 ps-5">
      {changes.map((change, index) => (
        <li key={index}>
          <bdi>{[change.owner, change.endpoint].filter(Boolean).join(' · ')}</bdi>
          {' · '}{t(`loginPolicySync.${change.effect}`)}
          {change.destination && <> · <bdi>{change.destination}</bdi>
            {' · '}{t(change.backgroundAllowed ? 'loginPolicySync.allowed' : 'loginPolicySync.restricted')}</>}
        </li>
      ))}
    </ul>
  </div>;
}
