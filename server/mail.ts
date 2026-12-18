/**
 * Sending email: links to confirm an address and to reset a forgotten password. On the live site it
 * goes through Resend (resend.com; RESEND_API_KEY and MAIL_FROM); in development the links are
 * written to the server's log instead.
 */
export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}
export type Mailer = (mail: Mail) => Promise<void>;

/** Sends through Resend's API (an HTTPS request: hosts that block email ports still allow it). */
export function resendMailer(apiKey: string, from: string): Mailer {
  return async (m) => {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`Resend: HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 300)}`);
  };
}

/** Development: the email goes to the server's log (with its link), not to anyone. */
export const logMailer: Mailer = async (m) => {
  console.log(`[mail] to ${m.to}: ${m.subject}\n${m.text}\n`);
};

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** An email with one button: a few lines of text, then the link. */
function linkMail(to: string, subject: string, lines: string[], button: string, url: string, after: string): Mail {
  const text = `${lines.join('\n\n')}\n\n${button}: ${url}\n\n${after}\n\n— paper.irl`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f3f0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:460px;margin:0 auto;background:#fff;border-radius:14px;padding:28px">
<p style="margin:0 0 18px;font-weight:700;font-size:18px">paper.irl</p>
${lines.map((l) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5">${escape(l)}</p>`).join('')}
<p style="margin:22px 0"><a href="${escape(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">${escape(button)}</a></p>
<p style="margin:0;font-size:13px;line-height:1.5;color:#666">${escape(after)}</p>
</div></body></html>`;
  return { to, subject, text, html };
}

export const confirmMail = (to: string, username: string, url: string) =>
  linkMail(
    to,
    'Confirm your email for paper.irl',
    [`Hi ${username}, confirm this address to log in with it and to reset your password if you forget it.`],
    'Confirm my email',
    url,
    "The link works for a day. If you didn't ask for this, ignore this email.",
  );

/**
 * Someone asked to use this address for an account when it is already another account's: the
 * owner hears about it (the person asking is told the same as for any address, so nobody can
 * find out who plays by trying addresses).
 */
export const takenMail = (to: string, url: string) =>
  linkMail(
    to,
    'Your email and paper.irl',
    [
      'Someone asked to use this email address for a paper.irl account, but it already belongs to your account, so nothing changed.',
      "If that was you, log in to your account instead. Forgot your password? Use \"Forgot password?\" on the Log in tab.",
    ],
    'Go to paper.irl',
    url,
    "If it wasn't you, you can ignore this email.",
  );

export const resetMail = (to: string, username: string, url: string) =>
  linkMail(
    to,
    'Reset your paper.irl password',
    [`Hi ${username}, someone (hopefully you) asked to reset the password of your paper.irl account.`],
    'Choose a new password',
    url,
    "The link works for an hour. If you didn't ask for this, ignore this email: your password stays as it is.",
  );
