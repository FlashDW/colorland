import { useEffect, useState } from 'react';
import type { AuthResult, LoginProvider, ServerConfig } from '../../shared/protocol';
import { api } from './api';
import { IconClose, Logo } from './icons';
import { ProviderButtons } from './SignInButtons';
import { isApp, SERVER } from './native';

type View = 'create' | 'login' | 'forgot' | 'sent' | 'pick';

/**
 * Sign up or log in: with Google or Apple, or a username and password (and an email, to reset a
 * forgotten password). `onClose` (the × or Escape) puts it away so the map can be looked around
 * without an account; the game offers it again whenever they want to draw. A new account goes
 * straight on to the tutorial (`created`), which shows the team they joined.
 */
export function Onboarding({
  signIn,
  onDone,
  onClose,
  initialMode = 'create',
}: {
  signIn: ServerConfig['signIn'];
  onDone: (r: AuthResult, created: boolean) => void;
  onClose: () => void;
  initialMode?: 'create' | 'login';
}) {
  const [view, setView] = useState<View>(initialMode);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [login, setLogin] = useState('');
  const [error, setError] = useState('');
  const [taken, setTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  /** After a first Google or Apple sign-in: the name to pick, and the server's ticket for it. */
  const [newcomer, setNewcomer] = useState<{ ticket: string; provider: LoginProvider; email: string | null } | null>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);

  const go = (v: View) => {
    setView(v);
    setError('');
    setTaken(false);
  };

  const run = async (work: () => Promise<void>, onError?: (err: Error & { status?: number; field?: string }) => void) => {
    setBusy(true);
    setError('');
    setTaken(false);
    try {
      await work();
    } catch (err) {
      setError((err as Error).message);
      onError?.(err as Error & { status?: number; field?: string });
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (view === 'create') {
      run(
        async () => onDone(await api.register(name.trim(), password, email.trim() || undefined), true),
        (err) => setTaken(err.status === 409 && err.field !== 'email'),
      );
    } else if (view === 'login') {
      run(async () => onDone(await api.login(name.trim(), password), false));
    } else if (view === 'forgot') {
      run(async () => {
        await api.forgotPassword(login.trim());
        go('sent');
      });
    } else if (view === 'pick' && newcomer) {
      run(
        async () => onDone(await api.finishSignIn(newcomer.ticket, name.trim()), true),
        (err) => {
          // The ticket lasts 15 minutes: after that, start again from the provider's button.
          if (err.status === 400 && /too long/.test(err.message)) {
            setNewcomer(null);
            setView('create');
          }
        },
      );
    }
  };

  const withProvider = (provider: LoginProvider, idToken: string, given?: string) =>
    run(async () => {
      const r = await api.signIn(provider, idToken, given);
      if ('needsName' in r) {
        setNewcomer({ ticket: r.ticket, provider, email: r.email });
        setName(r.suggestion);
        setView('pick');
      } else {
        onDone(r, !!r.created);
      }
    });

  const providerName = newcomer?.provider === 'apple' ? 'Apple' : 'Google';
  const label =
    view === 'create' ? 'Create account' : view === 'login' ? 'Log in' : view === 'pick' ? 'Pick a username' : 'Reset your password';
  const ready =
    view === 'create'
      ? name.trim().length >= 3 && password.length >= 6
      : view === 'login'
        ? name.trim().length >= 3 && password.length >= 1
        : view === 'forgot'
          ? login.trim().length >= 3
          : view === 'pick'
            ? name.trim().length >= 3
            : false;

  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit} aria-label={label}>
        <button type="button" className="icon-btn ghost modal-close" onClick={onClose} aria-label="Close and look around the map" title="Look around first">
          <IconClose />
        </button>
        <div className="brand big">
          <Logo size={28} />
          <span>Colorland</span>
        </div>

        {(view === 'create' || view === 'login') && (
          <>
            <p className="lead">
              The whole world is the map. Join one of four teams, press Start drawing and get moving: everywhere you
              go turns your team's color, and loops you close fill in.
            </p>
            <p className="small muted modal-browse">
              Just looking?{' '}
              <button type="button" className="link inline" onClick={onClose}>
                Look around the map first
              </button>
              , no account needed.
            </p>
            <div className="tabs" role="tablist">
              <button type="button" role="tab" aria-selected={view === 'create'} className={view === 'create' ? 'active' : ''} onClick={() => go('create')}>
                Create account
              </button>
              <button type="button" role="tab" aria-selected={view === 'login'} className={view === 'login' ? 'active' : ''} onClick={() => go('login')}>
                Log in
              </button>
            </div>
            <ProviderButtons google={signIn.google} apple={signIn.apple} busy={busy} onToken={withProvider} onError={setError} />
            <label className="field">
              <span>{view === 'login' && signIn.email ? 'Username or email' : 'Username'}</span>
              <input
                autoFocus={!isApp && !signIn.google && !signIn.apple}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={view === 'create' ? 'e.g. pixelwalker' : signIn.email ? 'Your username or email' : 'Your username'}
                maxLength={view === 'login' ? 254 : 20}
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
              />
            </label>
            {/* Not a <label> around it all: the Forgot button would take the label from the input. */}
            <div className="field">
              <span className="field-head">
                <label htmlFor="onb-password">Password</label>
                {view === 'login' && signIn.email && (
                  <button type="button" className="link small-link" onClick={() => { setLogin(name.trim()); go('forgot'); }}>
                    Forgot password?
                  </button>
                )}
              </span>
              <input
                id="onb-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={view === 'create' ? 'At least 6 characters' : 'Your password'}
                autoComplete={view === 'create' ? 'new-password' : 'current-password'}
              />
            </div>
            {/* The app has no Google or Apple buttons (see App.tsx), so those players need a password. */}
            {/* (It doesn't name Google or Apple: the app offers neither, see the App Store guide.) */}
            {isApp && view === 'login' && (
              <p className="small muted modal-note">
                Made your account on the website without a password? Set one in your profile there, then log in here
                with your username and that password.{' '}
                <a className="link inline" href={`${SERVER}/`} target="_blank" rel="noopener">
                  Open the website
                </a>
              </p>
            )}
            {view === 'create' && signIn.email && (
              <label className="field">
                <span>
                  Email <span className="optional">(optional)</span>
                </span>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="To reset a lost password"
                  maxLength={254}
                  autoComplete="email"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </label>
            )}
          </>
        )}

        {view === 'forgot' && (
          <>
            <h2 className="modal-title">Reset your password</h2>
            <p className="lead">
              Enter your username or your account's email. If the account has a confirmed email, we'll send it a link to
              set a new password.
            </p>
            <label className="field">
              <span>Username or email</span>
              <input
                autoFocus
                value={login}
                onChange={(e) => setLogin(e.target.value)}
                maxLength={254}
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
              />
            </label>
          </>
        )}

        {view === 'sent' && (
          <>
            <h2 className="modal-title">Check your email</h2>
            <p className="lead">
              If that account has a confirmed email, a link to set a new password is on its way. It works for an hour.
              Nothing there? Look in your spam folder.
            </p>
            <p className="small muted">
              No email on your account? Log in on a device where you're still logged in and add one in your profile, or
              {isApp ? ' log in on the website another way, if your account has one.' : ' sign in with Google or Apple if you connected them.'}
            </p>
          </>
        )}

        {view === 'pick' && newcomer && (
          <>
            <h2 className="modal-title">Pick a username</h2>
            <p className="lead">
              You're signing in with {providerName} for the first time. Other players see this name on the leaderboards,
              never your {newcomer.email ? 'email' : 'account'}.
            </p>
            <label className="field">
              <span>Username</span>
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={20}
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
              />
            </label>
          </>
        )}

        {error && (
          <p className="error">
            {error}
            {taken && (
              <>
                {' '}
                <button type="button" className="link inline" onClick={() => go('login')}>
                  Is it yours? Log in
                </button>
              </>
            )}
          </p>
        )}

        {view !== 'sent' && (
          <button className="primary" disabled={busy || !ready}>
            {busy
              ? 'Please wait…'
              : view === 'create' || view === 'pick'
                ? 'Create account'
                : view === 'login'
                  ? 'Log in'
                  : 'Send link'}
          </button>
        )}
        {(view === 'forgot' || view === 'sent' || view === 'pick') && (
          <button
            type="button"
            className={view === 'sent' ? 'primary' : 'link'}
            onClick={() => {
              setNewcomer(null);
              go(view === 'pick' ? 'create' : 'login');
            }}
          >
            {view === 'pick' ? 'Cancel' : 'Back to log in'}
          </button>
        )}

        {(view === 'create' || view === 'pick') && (
          <ul className="fineprint">
            <li>Other players never see your dot, and the map never shows who drew a pixel: only its team.</li>
            <li>Watch where you're going, not your phone. In a car, let a passenger hold the phone: never use it while driving.</li>
          </ul>
        )}
        {view !== 'sent' && (
          <p className="modal-privacy">
            {(view === 'create' || view === 'pick') && 'By making an account, you agree to the '}
            <a className="link small-link" href={`${SERVER}/terms`} target="_blank" rel="noopener">
              Terms of use
            </a>
            {view === 'create' || view === 'pick' ? ' and ' : ' · '}
            <a className="link small-link" href={`${SERVER}/privacy`} target="_blank" rel="noopener">
              Privacy policy
            </a>
            {(view === 'create' || view === 'pick') && '.'}
          </p>
        )}
      </form>
    </div>
  );
}
