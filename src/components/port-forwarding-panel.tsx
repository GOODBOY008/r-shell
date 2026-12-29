import { saveForwardRules, useForwardConnection } from '@/lib/forwarding-storage';
import { ForwardRuleList } from './forward-rule-list';

interface PortForwardingPanelProps {
  connectionId: string | null;
  savedConnectionId?: string | null;
  connectionNames: Record<string, string>;
  onActivateSession?: (id: string) => void;
}

export function PortForwardingPanel({ savedConnectionId, ...session }: PortForwardingPanelProps) {
  const { savedId, rules } = useForwardConnection(savedConnectionId, session.connectionId);

  // A rule being edited or confirmed must never carry over to the next tab.
  return (
    <ForwardRuleList
      key={JSON.stringify([session.connectionId, savedId])}
      rules={rules}
      savedConnectionId={savedId}
      session={session}
      onChange={next => !!savedId && saveForwardRules(savedId, next, { rules, sessionId: session.connectionId })}
    />
  );
}
