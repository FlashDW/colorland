import { useEffect, useState } from 'react';
import { TEAM_NAMES, type AuthResult } from '../../shared/protocol';
import { api } from './api';
import { IconClose, Logo } from './icons';

/**
 * Sign up or log in. `onClose` (the × or Escape) puts it away so the map can be looked around
 * without an account; the game offers it again whenever they want to paint.
 */
export function Onboarding({
  onDone,
  onClose,
  initialMode = 'create',
}: {
  onDone: (r: AuthResult) => void;
  onClose: () => void;
  initialMode?: 'create' | 'login';
}) {
  const [mode, setMode] = useState<'create' | 'login'>(initialMode);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [taken, setTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState<AuthResult | null>(null);
  useEffect(() => {
    if (joined) return; // the account exists: "Start painting" is the way on
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [joined, onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setTaken(false);
    try {
      if (mode === 'create') setJoined(await api.register(name.trim(), password));
      else onDone(await api.login(name.trim(), password));
    } catch (err) {
      setError((err as Error).message);
      setTaken(mode === 'create' && (err as { status?: number }).status === 409);
    } finally {
      setBusy(false);
    }
  };

  if (joined) {
    return (
      <div className="modal-backdrop">
        <div className="modal team-reveal">
          <div className={`team-swatch ${joined.team}`} />
          <h2>You're on Team {TEAM_NAMES[joined.team]}</h2>
          <p className="lead">
            On the <b>Competition</b> canvas you paint in {joined.team} and battle the other team for territory.
            On <b>Free draw</b> you can paint anything, in any colour: draft your picture, then press Paint. Each
            pixel uses one drop of paint; they come back over time. You start with a 5×5 square around you and
            20 drops: earn achievements to level up, and both grow, up to a 15×15 square and 80 drops.
          </p>
          <button className="primary" onClick={() => onDone(joined)}>Start painting</button>
        </div>
      </div>
    );
  }

  const switchTo = (m: 'create' | 'login') => {
    setMode(m);
    setError('');
    setTaken(false);
  };

  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit} aria-label={mode === 'create' ? 'Create account' : 'Log in'}>
        <button type="button" className="icon-btn ghost modal-close" onClick={onClose} aria-label="Close and look around the map" title="Look around first">
          <IconClose />
        </button>
        <div className="brand big">
          <Logo size={28} />
          <span>Colorland</span>
        </div>
        <p className="lead">
          One canvas covering the whole planet. You can paint the pixels around where you're standing —
          go somewhere new to paint somewhere new.
        </p>
        <p className="small muted modal-browse">
          Just looking?{' '}
          <button type="button" className="link inline" onClick={onClose}>
            Look around the map first
          </button>
          , no account needed.
        </p>
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'create'} className={mode === 'create' ? 'active' : ''} onClick={() => switchTo('create')}>
            Create account
          </button>
          <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} onClick={() => switchTo('login')}>
            Log in
          </button>
        </div>
        <label className="field">
          <span>Username</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={mode === 'create' ? 'e.g. pixelwalker' : 'Your username'}
            maxLength={20}
            autoComplete="username"
            autoCapitalize="off"
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={mode === 'create' ? 'At least 6 characters' : 'Your password'}
            autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
          />
        </label>
        {error && (
          <p className="error">
            {error}
            {taken && (
              <>
                {' '}
                <button type="button" className="link inline" onClick={() => switchTo('login')}>
                  Is it yours? Log in
                </button>
              </>
            )}
          </p>
        )}
        <button className="primary" disabled={busy || name.trim().length < 3 || password.length < (mode === 'create' ? 6 : 1)}>
          {busy ? 'Please wait…' : mode === 'create' ? 'Create account' : 'Log in'}
        </button>
        <ul className="fineprint">
          <li>Your exact location is never shown to other players. Pixels you paint are public.</li>
          <li>Only paint where it's safe and legal to be. Never enter private property or unsafe places to reach a pixel.</li>
        </ul>
      </form>
    </div>
  );
}
