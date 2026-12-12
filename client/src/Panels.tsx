import { useEffect, useState } from 'react';
import type { Leaderboards, PlayerStats } from '../../shared/protocol';
import { api } from './api';
import { IconClose } from './icons';

const fmt = (n: number) => n.toLocaleString();

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <aside className="sheet" role="dialog" aria-label={title}>
      <header className="sheet-head">
        <h2>{title}</h2>
        <button className="icon-btn ghost" onClick={onClose} aria-label="Close">
          <IconClose />
        </button>
      </header>
      <div className="sheet-body">{children}</div>
    </aside>
  );
}

export function LeaderboardPanel({
  data,
  me,
  onClose,
  onOpenPlayer,
}: {
  data: Leaderboards | null;
  me: PlayerStats | null;
  onClose: () => void;
  onOpenPlayer: (u: string) => void;
}) {
  const rows = data?.owned ?? [];
  return (
    <Sheet title="Leaderboard" onClose={onClose}>
      <p className="muted small">Pixels owned: pixels whose latest edit is yours, right now.</p>
      <ol className="board">
        {rows.length === 0 && <li className="empty muted">No pixels yet. Be the first.</li>}
        {rows.map((r, i) => (
          <li key={r.username} className={r.username === me?.username ? 'me' : ''}>
            <button onClick={() => onOpenPlayer(r.username)}>
              <span className="rank">{i + 1}</span>
              <span className="name">{r.username}</span>
              <span className="value">{fmt(r.value)}</span>
            </button>
          </li>
        ))}
      </ol>
      {me && (
        <div className="board-me">
          <span>You</span>
          <span className="muted">#{fmt(me.rank)}</span>
          <span className="value">{fmt(me.owned)}</span>
        </div>
      )}
      {data && <p className="muted small center">{fmt(data.players)} players on the canvas</p>}
    </Sheet>
  );
}

export function ProfilePanel({
  username,
  me,
  players,
  onClose,
}: {
  username: string;
  me: PlayerStats | null;
  players: number | undefined;
  onClose: () => void;
}) {
  const isMe = me?.username === username;
  const [other, setOther] = useState<PlayerStats | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (isMe) return;
    setOther(null);
    api.player(username).then(setOther, (e: Error) => setErr(e.message));
  }, [username, isMe]);
  const s = isMe ? me : other;
  return (
    <Sheet title={isMe ? 'Your profile' : 'Player'} onClose={onClose}>
      {err && <p className="muted">{err}</p>}
      {s && (
        <div className="profile">
          <div className="avatar" aria-hidden>
            {s.username.slice(0, 1).toUpperCase()}
          </div>
          <h3>{s.username}</h3>
          <div className="stat">
            <span className="stat-value">{fmt(s.owned)}</span>
            <span className="stat-label">Pixels owned</span>
            <span className="stat-rank">#{fmt(s.rank)}{players ? ` of ${fmt(players)} players` : ''}</span>
          </div>
        </div>
      )}
    </Sheet>
  );
}
