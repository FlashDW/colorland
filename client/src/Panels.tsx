import { useEffect, useState } from 'react';
import type { Account, BoardScope, Leaderboard, LoginProvider, Period, PlayerStats, ServerConfig, Team } from '../../shared/protocol';
import { TEAMS, TEAM_NAMES } from '../../shared/protocol';
import { formatDistance } from '../../shared/levels';
import { api } from './api';
import { IconClose, IconHelp } from './icons';
import { AchievementList, LevelCard, levelLine } from './Levels';
import { AppleButton, GoogleButton } from './SignInButtons';

const fmt = (n: number) => n.toLocaleString();

export function Sheet({
  title,
  subtitle,
  onClose,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** More buttons in the header, before Close. */
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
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
        <div className="sheet-actions">
          {actions}
          <button className="icon-btn ghost" onClick={onClose} aria-label="Close">
            <IconClose />
          </button>
        </div>
      </header>
      <div className="sheet-body">{children}</div>
    </aside>
  );
}

export const TeamDot = ({ team }: { team: Team }) => <span className={`team-dot ${team}`} aria-label={`Team ${TEAM_NAMES[team]}`} />;

/** The four teams' pixels: a bar split between them, and each team's count (leader first). */
export function TeamScore({ teams }: { teams: Record<Team, number> }) {
  const total = TEAMS.reduce((n, t) => n + teams[t], 0);
  const order = [...TEAMS].sort((a, b) => teams[b] - teams[a]);
  return (
    <div className="team-score">
      <div className="team-score-bar" aria-hidden>
        {total ? TEAMS.map((t) => <span key={t} className={t} style={{ width: `${(teams[t] / total) * 100}%` }} />) : <span className="none" />}
      </div>
      <div className="team-score-labels">
        {order.map((t) => (
          <span key={t}>
            <TeamDot team={t} /> {TEAM_NAMES[t]} <b>{fmt(teams[t])}</b>
          </span>
        ))}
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
  scope: BoardScope;
  onScope: (s: BoardScope) => void;
  period: Period;
  onPeriod: (p: Period) => void;
  /** The board for this area and time frame, once loaded. */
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
      : [fmt(board.players), board.players === 1 ? 'player' : 'players', 'drew', scope === 'world' ? '' : 'here', when].filter(Boolean).join(' ')
    : null;
  return (
    <Sheet title="Leaderboard" subtitle="Who holds the most pixels" onClose={onClose}>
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
      {board && <TeamScore teams={board.teams} />}
      <p className="muted small">
        {period === 'all'
          ? 'Pixels each player holds right now: ones they drew that no other team has drawn over since.'
          : `Pixels each player still holds that they drew ${when}.`}
      </p>
      <ol className={`board${state === 'loading' && board ? ' stale' : ''}`}>
        {!board && state === 'loading' && <li className="empty muted">Loading…</li>}
        {board && rows.length === 0 && (
          <li className="empty muted">{period === 'all' ? 'No pixels here yet. Be the first.' : `Nobody has drawn here ${when}. Be the first.`}</li>
        )}
        {rows.map((r, i) => (
          <li key={r.username} className={r.username === me?.username ? 'me' : ''}>
            <button onClick={() => onOpenPlayer(r.username)}>
              <span className="rank">{ranks[i]}</span>
              <span className="name">
                <TeamDot team={r.team} />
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
          {!mapNote && ' Each is colored by the team with the most pixels there.'}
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

/** Deleting your account, behind a confirmation: your password, or your username typed out. */
function DeleteAccount({
  token,
  username,
  hasPassword,
  onDeleted,
}: {
  token: string;
  username: string;
  hasPassword: boolean;
  onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [proof, setProof] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!open) {
    return (
      <button className="link danger small-link" onClick={() => setOpen(true)}>
        Delete account…
      </button>
    );
  }
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.deleteAccount(token, hasPassword ? { password: proof } : { username: proof });
      onDeleted();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <form className="pw-form delete-account" onSubmit={submit}>
      <p className="small">
        <strong>Delete your account?</strong> Your pixels come off the map, and your account, trips, achievements, email
        and sign-ins are erased for good. This can't be undone.
      </p>
      {hasPassword ? (
        <input
          type="password"
          placeholder="Your password"
          aria-label="Your password"
          value={proof}
          onChange={(e) => setProof(e.target.value)}
          autoComplete="current-password"
        />
      ) : (
        <input
          placeholder={`Type ${username} to confirm`}
          aria-label="Your username"
          value={proof}
          onChange={(e) => setProof(e.target.value)}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      )}
      {error && <p className="small error">{error}</p>}
      <div className="pw-actions">
        <button className="danger-btn" disabled={busy || !proof.trim()}>
          {busy ? 'Deleting…' : 'Delete my account'}
        </button>
        <button
          type="button"
          className="link"
          onClick={() => {
            setOpen(false);
            setProof('');
            setError('');
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function PasswordForm({
  token,
  hasPassword,
  nudge,
  onDone,
  onCancel,
}: {
  token: string;
  hasPassword: boolean;
  /** Say why to set one (there is no other way to log in to this account). */
  nudge?: boolean;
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
      {nudge && <p className="small notice">Set a password so you can log in to this account on your other devices.</p>}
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

const PROVIDER_NAMES: Record<LoginProvider, string> = { google: 'Google', apple: 'Apple' };

/** Your ways to log in: email (for resetting the password), Google, Apple, and the password. */
function LoginMethods({
  token,
  account,
  signIn,
  onAccount,
}: {
  token: string;
  account: Account;
  signIn: ServerConfig['signIn'] | null;
  onAccount: (a: Account) => void;
}) {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editingEmail, setEditingEmail] = useState(false);
  const [draft, setDraft] = useState('');
  const [showPw, setShowPw] = useState(false);
  const act = async (work: () => Promise<{ account: Account }>, done: string, after?: () => void) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      onAccount((await work()).account);
      setNote(done);
      after?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const sendLink = (email: string) =>
    act(() => api.setEmail(token, email), `We sent a link to ${email}. Open it to confirm your email.`, () => setEditingEmail(false));
  const connect = (p: LoginProvider, idToken: string) =>
    act(() => api.linkLogin(token, p, idToken), `${PROVIDER_NAMES[p]} is connected. You can log in with it on any device.`);
  const providers = (['google', 'apple'] as const).filter((p) => account.logins.includes(p) || signIn?.[p]);
  const emailShown = !!(signIn?.email || account.email || account.pendingEmail);
  const noWayIn = !account.hasPassword && !account.logins.length;
  return (
    <div className="logins">
      <h4>Logging in</h4>
      {note && <p className="small ok-note" role="status">{note}</p>}
      {error && <p className="small error" role="alert">{error}</p>}

      {emailShown && (
        <div className="login-row">
          <div className="login-head">
            <span className="login-name">Email</span>
            {!editingEmail && (
              <span className="login-actions">
                {signIn?.email && (
                  <button className="link small-link" disabled={busy} onClick={() => { setDraft(account.pendingEmail ?? ''); setEditingEmail(true); setNote(''); setError(''); }}>
                    {account.email || account.pendingEmail ? 'Change' : 'Add'}
                  </button>
                )}
                {account.email && (
                  <button className="link small-link" disabled={busy} onClick={() => act(() => api.setEmail(token, null), 'Your email is removed.')}>
                    Remove
                  </button>
                )}
              </span>
            )}
          </div>
          <span className="small muted login-what">
            {account.email ?? 'None yet. Add one so you can reset your password if you forget it.'}
          </span>
          {account.pendingEmail && !editingEmail && (
            <p className="small notice login-pending">
              Waiting for you to confirm <b>{account.pendingEmail}</b>: open the link we sent there.{' '}
              <button className="link inline" disabled={busy} onClick={() => sendLink(account.pendingEmail!)}>Send again</button>
              {' · '}
              <button className="link inline" disabled={busy} onClick={() => act(() => api.cancelEmail(token), 'Cancelled.')}>Cancel</button>
            </p>
          )}
          {editingEmail && (
            <form
              className="pw-form"
              onSubmit={(e) => {
                e.preventDefault();
                sendLink(draft.trim());
              }}
            >
              <input
                type="email"
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="you@example.com"
                maxLength={254}
                autoComplete="email"
                autoCapitalize="off"
                spellCheck={false}
              />
              <div className="pw-actions">
                <button className="secondary" disabled={busy || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.trim())}>
                  {busy ? 'Sending…' : 'Send confirmation link'}
                </button>
                <button type="button" className="link" onClick={() => setEditingEmail(false)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {providers.map((p) => {
        const on = account.logins.includes(p);
        const id = signIn?.[p];
        return (
          <div className="login-row" key={p}>
            <div className="login-head">
              <span className="login-name">{PROVIDER_NAMES[p]}</span>
              {on && (
                <span className="login-actions">
                  <button
                    className="link small-link"
                    disabled={busy}
                    onClick={() => act(() => api.unlinkLogin(token, p), `${PROVIDER_NAMES[p]} is disconnected.`)}
                  >
                    Disconnect
                  </button>
                </span>
              )}
            </div>
            <span className="small muted login-what">{on ? 'Connected' : `Log in with ${PROVIDER_NAMES[p]} on any device.`}</span>
            {!on && id && (
              <div className={`login-connect${busy ? ' busy' : ''}`}>
                {p === 'google' ? (
                  <GoogleButton clientId={id} text="continue_with" onToken={(t) => connect('google', t)} />
                ) : (
                  <AppleButton clientId={id} onToken={(t) => connect('apple', t)} onError={setError} />
                )}
              </div>
            )}
          </div>
        );
      })}

      <div className="login-row">
        <div className="login-head">
          <span className="login-name">Password</span>
          {!noWayIn && !showPw && (
            <span className="login-actions">
              <button className="link small-link" onClick={() => { setShowPw(true); setNote(''); setError(''); }}>
                {account.hasPassword ? 'Change' : 'Set one'}
              </button>
            </span>
          )}
        </div>
        {!noWayIn && !showPw && <span className="small muted login-what">{account.hasPassword ? 'Set' : 'None'}</span>}
        {(noWayIn || showPw) && (
          <PasswordForm
            token={token}
            hasPassword={account.hasPassword}
            nudge={noWayIn}
            onCancel={noWayIn ? undefined : () => setShowPw(false)}
            onDone={(n) => {
              setShowPw(false);
              setNote(n);
              setError('');
              onAccount({ ...account, hasPassword: true });
            }}
          />
        )}
      </div>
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
  onDeleted,
  signIn,
  onAccount,
  onTutorial,
}: {
  username: string;
  me: PlayerStats | null;
  token: string | null;
  players: number | undefined;
  onClose: () => void;
  onSignOut: () => void;
  /** Your account was deleted. */
  onDeleted: () => void;
  /** The ways to log in this server offers. */
  signIn: ServerConfig['signIn'] | null;
  /** Your ways to log in changed. */
  onAccount: (a: Account) => void;
  /** Shows how to play again. */
  onTutorial: () => void;
}) {
  const isMe = me?.username === username;
  const [other, setOther] = useState<PlayerStats | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    setErr('');
    if (isMe) return;
    setOther(null);
    // (Another player opened meanwhile: this answer is old news.)
    let current = true;
    api.player(username).then(
      (p) => current && setOther(p),
      (e: Error) => current && setErr(e.message),
    );
    return () => {
      current = false;
    };
  }, [username, isMe]);
  const s = isMe ? me : other;
  return (
    <Sheet
      title={isMe ? 'Your profile' : 'Player'}
      onClose={onClose}
      actions={
        isMe &&
        token && (
          <button className="icon-btn ghost help-btn" onClick={onTutorial} aria-label="How to play" title="How to play">
            <IconHelp />
          </button>
        )
      }
    >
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
            <div className="stat">
              <span className="stat-value">{fmt(s.owned)}</span>
              <span className="stat-label">Pixels held</span>
              <span className="stat-rank">{s.owned > 0 ? `#${fmt(s.rank)}${players ? ` of ${fmt(players)}` : ''}` : 'Not ranked yet'}</span>
            </div>
            {isMe && me?.progress && (
              <div className="stat">
                <span className="stat-value">{formatDistance(me.progress.distance)}</span>
                <span className="stat-label">Travelled while drawing</span>
                <span className="stat-rank">{fmt(me.progress.painted)} pixels drawn</span>
              </div>
            )}
          </div>
          {isMe && me?.progress && <AchievementList counts={me.progress} />}
          {isMe && (
            <p className="small muted privacy-note">
              Nobody can see which pixels are yours: the map only shows each pixel's team. Leaderboards list how many you hold.{' '}
              <a className="link inline" href="/privacy" target="_blank" rel="noopener">
                Privacy policy
              </a>
            </p>
          )}
          {isMe && token && (
            <div className="account">
              {me?.account && <LoginMethods token={token} account={me.account} signIn={signIn} onAccount={onAccount} />}
              <button className="link danger" onClick={onSignOut}>Log out on this device</button>
              {me?.account && (
                <DeleteAccount token={token} username={me.username} hasPassword={me.account.hasPassword} onDeleted={onDeleted} />
              )}
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}
