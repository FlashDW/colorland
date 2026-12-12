import { useEffect, useState } from 'react';
import type { BoardScope, CanvasId, Leaderboard, Period, PlayerStats, Team } from '../../shared/protocol';
import { TEAM_NAMES } from '../../shared/protocol';
import { api } from './api';
import { IconClose } from './icons';
import { AchievementList, LevelCard, levelLine } from './Levels';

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

const SCOPE_TABS: { id: BoardScope; label: string }[] = [
  { id: 'hood', label: 'Local' },
  { id: 'city', label: 'City' },
  { id: 'country', label: 'Country' },
  { id: 'world', label: 'World' },
];
const PERIOD_TABS: { id: Period; label: string }[] = [
  { id: 'day', label: 'Day' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
  { id: 'year', label: 'Year' },
  { id: 'all', label: 'All time' },
];
const PERIOD_TEXT: Record<Period, string> = {
  day: 'in the past day',
  week: 'in the past week',
  month: 'in the past 30 days',
  year: 'in the past year',
  all: '',
};
const AREA_WORD: Record<'hood' | 'city' | 'country', string> = { hood: 'neighbourhood', city: 'city', country: 'country' };

/** Says which area a board is for, or why it has none yet. */
function AreaLine({ scope, board, state }: { scope: Exclude<BoardScope, 'world'>; board: Leaderboard | null; state: BoardState }) {
  const word = AREA_WORD[scope];
  if (state === 'error' && !board) return <span className="muted">Couldn't load this leaderboard.</span>;
  if (!board) return <span className="muted">Finding your {word}…</span>;
  const area = board.area;
  if (!area) return null;
  if (area.id) return <span className="area-title">{area.name}</span>;
  const status = area.status;
  const why =
    status === 'pending'
      ? `Looking up your ${word} on OpenStreetMap…`
      : status === 'failed'
        ? `Couldn't reach OpenStreetMap to find your ${word}. Trying again shortly.`
        : status === 'off'
          ? scope === 'hood'
            ? null
            : `${word[0].toUpperCase()}${word.slice(1)} leaderboards are turned off on this server.`
          : scope === 'hood'
            ? 'OpenStreetMap has no neighbourhood or town boundary here.'
            : `OpenStreetMap has no ${word} here.`;
  return (
    <>
      <span className="area-title">{area.name}</span>
      {why && <span className="muted small area-status">{why}</span>}
    </>
  );
}

export type BoardState = 'loading' | 'ready' | 'error';

export function LeaderboardPanel({
  canvas,
  scope,
  onScope,
  period,
  onPeriod,
  board,
  state,
  me,
  onClose,
  onOpenPlayer,
  picked,
  onBackToMine,
  onShowOnMap,
  mapNote,
  mapStatus,
}: {
  canvas: CanvasId;
  scope: BoardScope;
  onScope: (s: BoardScope) => void;
  period: Period;
  onPeriod: (p: Period) => void;
  /** The board for this canvas, scope and time frame, once loaded. */
  board: Leaderboard | null;
  state: BoardState;
  me: PlayerStats | null;
  onClose: () => void;
  onOpenPlayer: (u: string) => void;
  /** The board is for an area picked on the map, not the one you are in. */
  picked: boolean;
  onBackToMine: () => void;
  onShowOnMap: () => void;
  /** Why no borders are drawn (e.g. zoomed out too far). */
  mapNote: string | null;
  /** Borders still loading here, or not loaded yet (shown under the hint). */
  mapStatus: string | null;
}) {
  const rows = board?.entries ?? [];
  // Equal scores share a rank (1, 1, 3), matching the rank on profiles.
  const ranks: number[] = [];
  rows.forEach((r, i) => ranks.push(i > 0 && r.value === rows[i - 1].value ? ranks[i - 1] : i + 1));
  const when = PERIOD_TEXT[period];
  const you = board?.you;
  const players = board
    ? scope === 'world' && period === 'all'
      ? `${fmt(board.players)} ${board.players === 1 ? 'player' : 'players'} on Colorland`
      : [fmt(board.players), board.players === 1 ? 'player' : 'players', 'painted', scope === 'world' ? '' : 'here', when].filter(Boolean).join(' ')
    : null;
  return (
    <Sheet title="Leaderboard" subtitle={CANVAS_NAMES[canvas]} onClose={onClose}>
      <div className="tabs scopes" role="tablist" aria-label="Area">
        {SCOPE_TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={scope === t.id} className={scope === t.id ? 'active' : ''} onClick={() => onScope(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="periods" role="radiogroup" aria-label="Time frame">
        {PERIOD_TABS.map((t) => (
          <button key={t.id} role="radio" aria-checked={period === t.id} className={period === t.id ? 'active' : ''} onClick={() => onPeriod(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {scope !== 'world' && (
        <div className="area-name">
          <AreaLine scope={scope} board={board} state={state} />
          {(board?.area?.id || picked) && (
            <span className="area-actions">
              {board?.area?.id && (
                <button className="link small-link" onClick={onShowOnMap}>
                  Show on map
                </button>
              )}
              {picked && (
                <button className="link small-link" onClick={onBackToMine}>
                  Back to your {AREA_WORD[scope]}
                </button>
              )}
            </span>
          )}
        </div>
      )}
      {canvas === 'battle' && board && <TeamScore teams={board.teams} />}
      <p className="muted small">
        {period === 'all'
          ? 'Pixels each player owns right now (their edit is the latest on that pixel).'
          : `Pixels each player still owns that they painted ${when}.`}
      </p>
      <ol className={`board${state === 'loading' && board ? ' stale' : ''}`}>
        {!board && state === 'loading' && <li className="empty muted">Loading…</li>}
        {board && rows.length === 0 && (
          <li className="empty muted">{period === 'all' ? 'No pixels here yet. Be the first.' : `Nobody has painted here ${when}. Be the first.`}</li>
        )}
        {rows.map((r, i) => (
          <li key={r.username} className={r.username === me?.username ? 'me' : ''}>
            <button onClick={() => onOpenPlayer(r.username)}>
              <span className="rank">{ranks[i]}</span>
              <span className="name">
                {canvas === 'battle' && <TeamDot team={r.team} />}
                {r.username}
              </span>
              <span className="value">{fmt(r.value)}</span>
            </button>
          </li>
        ))}
      </ol>
      {me && you && (
        <div className="board-me">
          <span>You</span>
          <span className="muted">{you.rank ? `#${fmt(you.rank)}` : '—'}</span>
          <span className="value">{fmt(you.value)}</span>
        </div>
      )}
      {players && <p className="muted small center">{players}</p>}
      {scope !== 'world' && (
        <p className="muted small map-hint">
          {mapNote ?? `Tap any ${AREA_WORD[scope]} on the map to see its leaderboard.`}
          {canvas === 'battle' && !mapNote && ' Each is coloured by the team with more pixels there.'}
        </p>
      )}
      {scope !== 'world' && mapStatus && (
        <p className="muted small map-status" role="status">
          {mapStatus}
        </p>
      )}
    </Sheet>
  );
}

function PasswordForm({
  token,
  hasPassword,
  onDone,
  onCancel,
}: {
  token: string;
  hasPassword: boolean;
  onDone: (message: string) => void;
  onCancel?: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.setPassword(token, next, hasPassword ? current : undefined);
      onDone(
        r.signedOutOthers
          ? 'Password changed. Your other devices were logged out.'
          : hasPassword
            ? 'Password changed.'
            : 'Password saved. You can now log in on your other devices.',
      );
    } catch (err) {
      setError((err as Error).message);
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
      {error && <p className="small error">{error}</p>}
      <div className="pw-actions">
        <button className="secondary" disabled={busy || next.length < 6 || (hasPassword && !current)}>
          {busy ? 'Saving…' : hasPassword ? 'Change password' : 'Set password'}
        </button>
        {onCancel && (
          <button type="button" className="link" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** Your privacy setting: hide your name from your pixels. */
function PrivacySetting({ token, me, onSettings }: { token: string; me: PlayerStats; onSettings: (me: PlayerStats) => void }) {
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const hidden = !!me.hideName;
  const change = (hideName: boolean) => {
    setSaving(true);
    setErr('');
    api.settings(token, { hideName }).then(
      (m) => {
        setSaving(false);
        onSettings(m);
      },
      (e: Error) => {
        setSaving(false);
        setErr(e.message);
      },
    );
  };
  return (
    <div className="privacy">
      <label className="switch-row">
        <span className="switch-text">
          <b>Hide my name on my pixels</b>
          <span className="small muted">
            {hidden
              ? 'Other players see your pixels, but not who painted them. You still see your name on yours. Leaderboards still list you.'
              : 'Your pixels show your name to everyone who taps them. Turn this on so they can’t tell which pixels are yours (for example, around your home).'}
          </span>
        </span>
        <input type="checkbox" role="switch" className="switch" checked={hidden} disabled={saving} onChange={(e) => change(e.target.checked)} />
      </label>
      {err && <p className="small error-note" role="alert">{err}</p>}
    </div>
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
  onSettings,
}: {
  username: string;
  me: PlayerStats | null;
  token: string | null;
  players: number | undefined;
  onClose: () => void;
  onSignOut: () => void;
  onPasswordSet: () => void;
  /** Your settings changed (the server's answer). */
  onSettings: (me: PlayerStats) => void;
}) {
  const isMe = me?.username === username;
  const [other, setOther] = useState<PlayerStats | null>(null);
  const [err, setErr] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [pwNote, setPwNote] = useState('');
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
          {isMe && me?.progress ? (
            <LevelCard counts={me.progress} />
          ) : (
            typeof s.level === 'number' && <p className="level-line">{levelLine(s.level)}</p>
          )}
          <div className="stats">
            {(['free', 'battle'] as const).map((c) => (
              <div className="stat" key={c}>
                <span className="stat-value">{fmt(s[c].owned)}</span>
                <span className="stat-label">Owned · {CANVAS_NAMES[c]}</span>
                <span className="stat-rank">
                  {s[c].owned > 0 ? `#${fmt(s[c].rank)}${players ? ` of ${fmt(players)}` : ''}` : 'Not ranked yet'}
                </span>
              </div>
            ))}
          </div>
          {isMe && me?.progress && <AchievementList counts={me.progress} />}
          {isMe && token && me && <PrivacySetting token={token} me={me} onSettings={onSettings} />}
          {isMe && token && (
            <div className="account">
              {pwNote && <p className="small ok-note" role="status">{pwNote}</p>}
              {!me?.hasPassword || showPw ? (
                <PasswordForm
                  token={token}
                  hasPassword={!!me?.hasPassword}
                  onCancel={me?.hasPassword ? () => setShowPw(false) : undefined}
                  onDone={(note) => {
                    setShowPw(false);
                    setPwNote(note);
                    onPasswordSet();
                  }}
                />
              ) : (
                <button className="link" onClick={() => { setShowPw(true); setPwNote(''); }}>Change password</button>
              )}
              <button className="link danger" onClick={onSignOut}>Log out on this device</button>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}
