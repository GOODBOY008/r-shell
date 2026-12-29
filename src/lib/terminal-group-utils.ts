import type { TFunction } from 'i18next';
import type { TerminalTab } from './terminal-group-types';

// New session ids sort in creation order, including the numeric counter for
// simultaneous opens. Older UUID-based local tabs still have a stable order.
const sessionIds = new Intl.Collator('en', { numeric: true });

export function getTabDisplayName(tab: TerminalTab, groupTabs: TerminalTab[], label = tab.name): string {
  // Editors share their owner's saved connection but do not open another session.
  if (tab.tabType === 'editor') return label;
  const profileId = tab.originalConnectionId || tab.id;
  const siblings = groupTabs.filter(other => tab.tabType === 'local-terminal'
    ? other.tabType === 'local-terminal' && other.name === tab.name
    : other.tabType !== 'local-terminal' && other.tabType !== 'editor'
      && (other.originalConnectionId || other.id) === profileId);
  if (siblings.length <= 1) return label;

  // The label follows the session when the tab strip is reordered.
  const preceding = siblings.filter(({ id }) => {
    const comparison = sessionIds.compare(id, tab.id);
    return comparison < 0 || (comparison === 0 && id < tab.id);
  });
  return `${label} (${preceding.length + 1})`;
}

const WINDOWS_SHELL_NAMES = new Map([
  ['pwsh.exe', 'PowerShell'],
  ['powershell.exe', 'Windows PowerShell'],
  ['cmd.exe', 'CMD'],
]);

/** Use the same group-local duplicate numbers in the tab strip and input prompts. */
export function getTerminalTabLabel(tab: TerminalTab, tabs: TerminalTab[], t: TFunction): string {
  if (tab.tabType !== 'local-terminal') return getTabDisplayName(tab, tabs);
  const shell = WINDOWS_SHELL_NAMES.get(tab.name.toLowerCase()) ?? tab.name;
  const label = shell ? t('localShell.tabTitle', { shell }) : t('localShell.title');
  return getTabDisplayName(tab, tabs, label);
}
