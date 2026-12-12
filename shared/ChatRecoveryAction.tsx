import { Route } from 'lucide-react';

export function ChatRecoveryAction({ busy, onClick, en = false }: { busy: boolean; onClick: () => void; en?: boolean }) {
  return <div><button type="button" className="tool-btn" disabled={busy} onClick={onClick}>
    <Route size={14} aria-hidden="true" /> {en ? 'Generate interactive diagram' : '生成交互图解'}
  </button></div>;
}
