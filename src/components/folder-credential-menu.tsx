import { KeyRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSharedCredentials } from '@/lib/shared-credentials';
import { getFolderCredential, setFolderCredential } from '@/lib/folder-credentials';
import { notify } from '@/lib/notifications';
import {
  ContextMenuLabel, ContextMenuPortal, ContextMenuRadioGroup, ContextMenuRadioItem,
  ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger,
} from './ui/context-menu';

export function FolderCredentialMenu({ folderId }: { folderId: string }) {
  const { t } = useTranslation();
  const credentials = useSharedCredentials();
  let selected: string | undefined;
  try { selected = getFolderCredential(folderId); } catch { /* still allow clearing the preference */ }
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className="gap-2">
        <KeyRound className="mr-2 size-4" />
        {t('folderCredentials.title')}
      </ContextMenuSubTrigger>
      <ContextMenuPortal>
        <ContextMenuSubContent
          collisionPadding={6}
          className="max-h-(--radix-context-menu-content-available-height) max-w-[min(20rem,40vw)] overflow-y-auto"
        >
          <ContextMenuLabel className="text-xs font-normal text-muted-foreground">
            {t('folderCredentials.hint')}
          </ContextMenuLabel>
          <ContextMenuSeparator />
          <ContextMenuRadioGroup
            value={credentials.some(c => c.id === selected) ? selected : ''}
            onValueChange={id => {
              try { setFolderCredential(folderId, id || undefined); }
              catch { notify.error(t('folderCredentials.failed')); }
            }}
          >
            <ContextMenuRadioItem value="">{t('folderCredentials.none')}</ContextMenuRadioItem>
            {credentials.map(c => (
              <ContextMenuRadioItem key={c.id} value={c.id}>
                <span className="min-w-0 break-all">
                  {c.name}
                  <span className="block text-xs text-muted-foreground">
                    {c.username ? (c.domain ? c.domain + '\\' + c.username : c.username) : 'VNC'}
                  </span>
                </span>
              </ContextMenuRadioItem>
            ))}
          </ContextMenuRadioGroup>
        </ContextMenuSubContent>
      </ContextMenuPortal>
    </ContextMenuSub>
  );
}
