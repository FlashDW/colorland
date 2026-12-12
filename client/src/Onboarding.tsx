import { useState } from 'react';
import { api } from './api';
import { Logo } from './icons';

export function Onboarding({ onDone }: { onDone: (username: string, token: string) => void }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.register(name.trim());
      onDone(r.username, r.token);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit}>
        <div className="brand big">
          <Logo size={28} />
          <span>Colorland</span>
        </div>
        <p className="lead">
          One canvas covering the whole planet. You can paint the 9 pixels around where you're standing —
          go somewhere new to paint somewhere new.
        </p>
        <label className="field">
          <span>Choose a username</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. pixelwalker"
            maxLength={20}
            autoComplete="nickname"
            autoCapitalize="off"
            spellCheck={false}
          />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy || name.trim().length < 3}>
          {busy ? 'Joining…' : 'Start painting'}
        </button>
        <ul className="fineprint">
          <li>Your exact location is never shown to other players. Pixels you paint are public.</li>
          <li>Only paint where it's safe and legal to be. Never enter private property or unsafe places to reach a pixel.</li>
        </ul>
      </form>
    </div>
  );
}
