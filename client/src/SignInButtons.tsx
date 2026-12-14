import { useEffect, useRef, useState } from 'react';

/**
 * "Continue with Google" and "Continue with Apple". Each gives an ID token from the provider, which
 * the server checks (server/oauth.ts). They show only when the server has the provider's client id.
 */

const GOOGLE_SRC = 'https://accounts.google.com/gsi/client';
const APPLE_SRC = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js';

interface GoogleId {
  initialize(o: { client_id: string; callback: (r: { credential: string }) => void; ux_mode?: 'popup'; auto_select?: boolean }): void;
  renderButton(el: HTMLElement, o: Record<string, string | number>): void;
}
interface AppleAuth {
  init(o: { clientId: string; scope: string; redirectURI: string; usePopup: boolean }): void;
  signIn(): Promise<{ authorization: { id_token: string }; user?: { name?: { firstName?: string; lastName?: string } } }>;
}
declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleId } };
    AppleID?: { auth: AppleAuth };
  }
}

const scripts = new Map<string, Promise<void>>();
function loadScript(src: string): Promise<void> {
  let p = scripts.get(src);
  if (!p) {
    p = new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        scripts.delete(src); // so the next try loads it again
        s.remove();
        reject(new Error(`could not load ${src}`));
      };
      document.head.appendChild(s);
    });
    scripts.set(src, p);
  }
  return p;
}

/** Google's own button (it has to be: it opens Google's sign-in window). */
export function GoogleButton({
  clientId,
  onToken,
  text = 'continue_with',
}: {
  clientId: string;
  onToken: (idToken: string) => void;
  text?: 'continue_with' | 'signin_with' | 'signup_with';
}) {
  const el = useRef<HTMLDivElement>(null);
  const got = useRef(onToken);
  got.current = onToken;
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let gone = false;
    setFailed(false);
    loadScript(GOOGLE_SRC)
      .then(() => {
        const g = window.google?.accounts?.id;
        if (gone || !el.current) return;
        if (!g) throw new Error('no google');
        // One callback for the page: the button shown last (there is only ever one) gets the token.
        g.initialize({ client_id: clientId, callback: (r) => got.current(r.credential), ux_mode: 'popup', auto_select: false });
        const width = Math.max(200, Math.min(400, Math.floor(el.current.clientWidth)));
        g.renderButton(el.current, { type: 'standard', theme: 'outline', size: 'large', text, shape: 'pill', logo_alignment: 'center', width });
      })
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
    };
  }, [clientId, text, tries]);
  if (failed) {
    return (
      <p className="small muted provider-failed">
        Couldn't load Google sign-in.{' '}
        <button type="button" className="link inline" onClick={() => setTries((n) => n + 1)}>
          Try again
        </button>
      </p>
    );
  }
  return <div ref={el} className="gsi-btn" />;
}

/** Sign in with Apple, in Apple's window. Apple gives the name only the first time. */
export function AppleButton({
  clientId,
  onToken,
  onError,
  label = 'Continue with Apple',
}: {
  clientId: string;
  onToken: (idToken: string, name?: string) => void;
  onError: (message: string) => void;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  // Loaded ahead, so the click opens Apple's window straight away (pop-up blockers want that).
  useEffect(() => void loadScript(APPLE_SRC).catch(() => undefined), []);
  const start = async () => {
    setBusy(true);
    try {
      if (!window.AppleID) await loadScript(APPLE_SRC);
      const auth = window.AppleID?.auth;
      if (!auth) throw { error: 'not_loaded' };
      auth.init({ clientId, scope: 'name email', redirectURI: `${location.origin}/`, usePopup: true });
      const r = await auth.signIn();
      const n = r.user?.name;
      onToken(r.authorization.id_token, [n?.firstName, n?.lastName].filter(Boolean).join(' ') || undefined);
    } catch (e) {
      const code = (e as { error?: string } | null)?.error;
      if (code === 'popup_closed_by_user' || code === 'user_cancelled_authorize') return;
      onError(
        code === 'popup_blocked_by_browser'
          ? 'Your browser blocked the Apple window. Allow pop-ups for this site and try again.'
          : code === 'not_loaded' || (e instanceof Error && /could not load/.test(e.message))
            ? "Couldn't load Apple sign-in. Check your connection and try again."
            : "Couldn't sign in with Apple. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="apple-btn" onClick={start} disabled={busy}>
      <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden fill="currentColor">
        <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
      </svg>
      <span>{busy ? 'Waiting for Apple…' : label}</span>
    </button>
  );
}

/** Both buttons (those the server offers), then "or" before the username form. */
export function ProviderButtons({
  google,
  apple,
  busy,
  onToken,
  onError,
}: {
  google: string | null;
  apple: string | null;
  busy: boolean;
  onToken: (provider: 'google' | 'apple', idToken: string, name?: string) => void;
  onError: (message: string) => void;
}) {
  if (!google && !apple) return null;
  return (
    <>
      <div className={`providers${busy ? ' busy' : ''}`}>
        {google && <GoogleButton clientId={google} onToken={(t) => onToken('google', t)} />}
        {apple && <AppleButton clientId={apple} onToken={(t, n) => onToken('apple', t, n)} onError={onError} />}
      </div>
      <div className="or" role="separator">
        <span>or</span>
      </div>
    </>
  );
}
