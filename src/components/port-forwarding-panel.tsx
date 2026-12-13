import { ForwardRuleList } from './forward-rule-list';

interface PortForwardingPanelProps {
  connectionId: string | null;
  savedConnectionId?: string | null;
  connectionNames: Record<string, string>;
  onActivateSession?: (id: string) => void;
}

export function PortForwardingPanel(session: PortForwardingPanelProps) {
  return (
    <ForwardRuleList key={session.connectionId} rules={[]} session={session} onChange={() => false} />
  );
}
