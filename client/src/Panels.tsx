import { useEffect, useState } from 'react';
import type { CanvasId, Leaderboard, PlayerStats, Team } from '../../shared/protocol';
import { TEAM_NAMES } from '../../shared/protocol';
import { api } from './api';
import { IconClose } from './icons';

const fmt = (n: number) => n.toLocaleString();
export const CANVAS_NAMES: Record<CanvasId, string> = { free: 'Free draw', battle: 'Competition' };

export function Sheet({ title, subtitle, onClose, children }: { title: string; subtitle?: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <aside className="sheet" role="dialog" aria-label={title}>
      <header className="sheet-head">
        <div>
          <h2>{title}</h2>
          {subtitle && <p className="sheet-sub">{subtitle}</p>}
        </div>
        <button className="icon-btn ghost" onClick={onClose} aria-label="Close">
          <IconClose />
        </button>
      </header>
      <div className="sheet-body">{children}</div>
    </aside>
  );
}

export const TeamDot = ({ team }: { team: Team }) => <span className={`team-dot ${team}`} aria-label={`Team ${TEAM_NAMES[team]}`} />;

export function TeamScore({ teams }: { teams: Record<Team, number> }) {
  const total = teams.red + teams.blue;
  const red = total ? (teams.red / total) * 100 : 50;
  return (
    <div className="team-score">
      <div className="team-score-labels">
        <span><TeamDot team="red" /> Red <b>{fmt(teams.red)}</b></span>
        <span><b>{fmt(teams.blue)}</b> Blue <TeamDot team="blue" /></span>
      </div>
      <div className="team-score-bar">
        <span className="red" style={{ width: `${red}%` }} />
        <span className="blue" style={{ width: `${100 - red}%` }} />
      </div>
    </div>
  );
}

export type Scope = 'nearby' | 'world';

export function LeaderboardPanel({
  canvas,
  scope,
  onScope,
  world,
  nearby,
  nearbyState,
  me,
  onClose,
  onOpenPlayer,
}: {
  canvas: CanvasId;
  scope: Scope;
  onScope: (s: Scope) => void;
  world: Leaderboard | null;
  nearby: Leaderboard | null;
  nearbyState: 'loading' | 'ready' | 'error';
  me: PlayerStats | null;
  onClose: () => void;
  onOpenPlayer: (u: string) => void;
}) {
  const data = scope === 'world' ? world : nearby;
  const rows = data?.entries ?? [];
  const mine = me ? me[canvas] : null;
  const myNearbyIndex = me ? rows.findIndex((r) => r.username === me.username) : -1;
  return (
    <Sheet title="Leaderboard" subtitle={CANVAS_NAMES[canvas]} onClose={onClose}>
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={scope === 'nearby'} className={scope === 'nearby' ? 'active' : ''} onClick={() => onScope('nearby')}>
          Nearby
        </button>
        <button role="tab" aria-selected={scope === 'world'} className={scope === 'world' ? 'active' : ''} onClick={() => onScope('world')}>
          World
        </button>
      </div>
      {scope === 'nearby' && (
        <div className="area-name">
          {nearbyState === 'loading' && !nearby ? (
            <span className="muted">Finding your neighbourhood…</span>
          ) : nearbyState === 'error' ? (
            <span className="muted">Couldn't load the local leaderboard.</span>
          ) : (
            nearby?.area && (
              <>
                <span className="area-title">{nearby.area.name}</span>
                {nearby.area.id && <span className="muted small"> · borders shown on the map</span>}
              </>
            )
          )}
        </div>
      )}
      {canvas === 'battle' && data && <TeamScore teams={data.teams} />}
      <p className="muted small">Pixels owned{scope === 'nearby' ? ' in this area' : ''}: pixels whose latest edit is yours, right now.</p>
      <ol className="board">
        {data && rows.length === 0 && <li className="empty muted">No pixels here yet. Be the first.</li>}
        {rows.map((r, i) => (
          <li key={r.username} className={r.username === me?.username ? 'me' : ''}>
            <button onClick={() => onOpenPlayer(r.username)}>
              <span className="rank">{i + 1}</span>
              <span className="name">
                {canvas === 'battle' && <TeamDot team={r.team} />}
                {r.username}
              </span>
              <span className="value">{fmt(r.value)}</span>
            </button>
          </li>
        ))}
      </ol>
      {me && mine && (
        <div className="board-me">
          <span>You</span>
          <span className="muted">
            {scope === 'world' ? `#${fmt(mine.rank)}` : myNearbyIndex >= 0 ? `#${myNearbyIndex + 1}` : '—'}
          </span>
          <span className="value">{fmt(scope === 'world' ? mine.owned : myNearbyIndex >= 0 ? rows[myNearbyIndex].value : 0)}</span>
        </div>
      )}
      {data && (
        <p className="muted small center">
          {fmt(data.players)} {scope === 'world' ? 'players on Colorland' : 'players painted here'}
        </p>
      )}
    </Sheet>
  );
}

function PasswordForm({ token, hasPassword, onDone }: { token: string; hasPassword: boolean; onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.setPassword(token, next, hasPassword ? current : undefined);
      setMsg({
        text: r.signedOutOthers
          ? 'Password changed. Your other devices were logged out.'
          : 'Password saved. You can now log in on your other devices.',
        ok: true,
      });
      setCurrent('');
      setNext('');
      onDone();
    } catch (err) {
      setMsg({ text: (err as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="pw-form" onSubmit={submit}>
      {!hasPassword && <p className="small notice">Set a password so you can log in to this account on your other devices.</p>}
      {hasPassword && (
        <input type="password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
      )}
      <input
        type="password"
        placeholder={hasPassword ? 'New password' : 'Password (6+ characters)'}
        value={next}
        onChange={(e) => setNext(e.target.value)}
        autoComplete="new-password"
      />
      {msg && <p className={`small ${msg.ok ? 'muted' : 'error'}`}>{msg.text}</p>}
      <button className="secondary" disabled={busy || next.length < 6 || (hasPassword && !current)}>
        {hasPassword ? 'Change password' : 'Set password'}
      </button>
    </form>
  );
}

export function ProfilePanel({
  username,
  me,
  token,
  players,
  onClose,
  onSignOut,
  onPasswordSet,
}: {
  username: string;
  me: PlayerStats | null;
  token: string | null;
  players: number | undefined;
  onClose: () => void;
  onSignOut: () => void;
  onPasswordSet: () => void;
}) {
  const isMe = me?.username === username;
  const [other, setOther] = useState<PlayerStats | null>(null);
  const [err, setErr] = useState('');
  const [showPw, setShowPw] = useState(false);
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
          <div className={`avatar ${s.team}`} aria-hidden>
            {s.username.slice(0, 1).toUpperCase()}
          </div>
          <h3>{s.username}</h3>
          <span className={`team-badge ${s.team}`}>Team {TEAM_NAMES[s.team]}</span>
          <div className="stats">
            {(['free', 'battle'] as const).map((c) => (
              <div className="stat" key={c}>
                <span className="stat-value">{fmt(s[c].owned)}</span>
                <span className="stat-label">Owned · {CANVAS_NAMES[c]}</span>
                <span className="stat-rank">#{fmt(s[c].rank)}{players ? ` of ${fmt(players)}` : ''}</span>
              </div>
            ))}
          </div>
          {isMe && token && (
            <div className="account">
              {!me?.hasPassword || showPw ? (
                <PasswordForm token={token} hasPassword={!!me?.hasPassword} onDone={() => { setShowPw(false); onPasswordSet(); }} />
              ) : (
                <button className="link" onClick={() => setShowPw(true)}>Change password</button>
              )}
              <button className="link danger" onClick={onSignOut}>Log out on this device</button>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}
