import { useEffect, useState } from 'react';
import type { AuthResult } from '../../shared/protocol';
import { api } from './api';
import { IconClose, Logo } from './icons';

/** A link from one of the game's emails: set a new password, or confirm an email address. */
export type EmailLink = { kind: 'reset' | 'confirm'; link: string };

/**
 * The link in the address (`?reset=…` or `?confirm=…`), taken out of it straight away so a reload
 * or a shared screenshot doesn't carry it. Read once, when the page loads.
 */
export function takeEmailLink(): EmailLink | null {
  const q = new URLSearchParams(location.search);
  const reset = q.get('reset');
  const confirm = q.get('confirm');
  if (!reset && !confirm) return null;
  q.delete('reset');
  q.delete('confirm');
  const rest = q.toString();
  history.replaceState(history.state, '', `${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`);
  return reset ? { kind: 'reset', link: reset } : { kind: 'confirm', link: confirm! };
}

let confirming: Promise<{ email: string }> | null = null;
/** Confirms the address in a link (once, however often it's asked). */
export const confirmEmailOnce = (link: string) => (confirming ??= api.confirmEmail(link));

/** From a reset email: pick a new password, which logs you in here and out everywhere else. */
export function ResetPassword({ link, onDone, onClose }: { link: string; onDone: (r: AuthResult) => void; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(await api.resetPassword(link, password));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit} aria-label="Set a new password">
        <button type="button" className="icon-btn ghost modal-close" onClick={onClose} aria-label="Close">
          <IconClose />
        </button>
        <div className="brand big">
          <Logo size={28} />
          <span>paper.irl</span>
        </div>
        <h2 className="modal-title">Set a new password</h2>
        <p className="lead">You'll be logged in here, and logged out on your other devices until you log in again with it.</p>
        <label className="field">
          <span>New password</span>
          <input
            autoFocus
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="At least 6 characters"
            autoComplete="new-password"
          />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy || password.length < 6}>
          {busy ? 'Saving…' : 'Save and log in'}
        </button>
      </form>
    </div>
  );
}
