/**
 * The help page, at /support: answers to the usual questions (location, account, other players) and
 * how to reach the person who runs the game. It's the app's Support URL in the App Store. Served by
 * the server like the privacy policy (see privacy.ts).
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function supportPage({ contact, email }: { contact?: string; email: boolean }): string {
  // Without email on this server, the log-in screen has no "Forgot password?": the owner sends a
  // link instead (Owner tools on the player's profile).
  const forgot = email
    ? `If your account has a confirmed email, use “Forgot password?” on the log-in screen. If it
    doesn't, get in touch (below): once it's clear the account is yours, you'll get a link to set a
    new password.`
    : `If you joined with Google or Apple on the website, log in with it there and set a new password
    in your profile. Otherwise get in touch (below): once it's clear the account is yours, you'll get
    a link to set a new password.`;
  const reach = contact
    ? `Email <a href="mailto:${esc(contact)}">${esc(contact)}</a> and say which username it's about.`
    : 'Contact the person who runs this game, and say which username it’s about.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Help · Colorland</title>
<style>
  :root { color-scheme: light; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color: #141414; }
  body { margin: 0; background: #f4f4f3; }
  main { max-width: 680px; margin: 0 auto; padding: 32px 20px 64px; line-height: 1.6; font-size: 16px; }
  h1 { font-size: 28px; letter-spacing: -0.01em; margin: 8px 0 16px; }
  h2 { font-size: 18px; margin: 32px 0 6px; }
  p, li { color: #333; }
  ul { padding-left: 20px; }
  li { margin: 6px 0; }
  a { color: #141414; text-underline-offset: 3px; }
  .back { font-weight: 600; font-size: 15px; }
</style>
</head>
<body>
<main>
<a class="back" href="/">← Back to Colorland</a>
<h1>Help</h1>

<h2>How to play</h2>
<p>You're on one of four teams. Tap <strong>Start drawing</strong> and walk, run or ride (as a
passenger): your path is drawn on the map in your team's color. Come back to your own trail to close
a loop, and everything inside it becomes your team's. In the iPhone app, you can lock your phone and
put it away while you move (see below). On the website, keep the game open on screen while you move;
it keeps the screen on while you draw.</p>

<h2>Drawing with the phone locked</h2>
<p>In the iPhone app, drawing goes on when you lock your phone or switch to another app, until you
tap <strong>Stop</strong>. Meanwhile your iPhone shows that Colorland is using your location (a blue
bubble or a location arrow at the top of the screen). Your trail is drawn as you walk, every 10
seconds or so, and other players see it as it happens. Where you have no signal, it's drawn once you
do, or when you open Colorland again; back in the app, the bar counts what you drew meanwhile. It
stops by itself after an hour without moving or after 10 hours, and if you swipe Colorland away in
the app switcher. Location allowed <strong>While Using the App</strong> is all it needs.</p>

<h2>My location isn't working</h2>
<p>In the iPhone app:</p>
<ul>
  <li>Settings → Privacy &amp; Security → Location Services: on.</li>
  <li>Settings → Apps → Colorland → Location (on older iOS, Settings → Colorland → Location):
    <strong>While Using the App</strong>, with <strong>Precise Location</strong> on.</li>
  <li>Go outside or near a window: indoors, your position can be off by a lot.</li>
</ul>
<p>In a web browser, allow location for this site when asked. On an iPhone, Safari also needs
Settings → Privacy &amp; Security → Location Services → Safari Websites set to While Using the App.
When the game can't find you, tap its location message for step-by-step help for your device.</p>

<h2>My account</h2>
<ul>
  <li><strong>Forgot your password?</strong> ${forgot}</li>
  <li><strong>Delete your account:</strong> open your profile and tap “Delete account…” at the bottom.
    Your account and everything it drew are removed right away.</li>
</ul>

<h2>Someone is being offensive</h2>
<p>Tap their name on a leaderboard to open their profile. There you can <strong>Report</strong>
them (reports are looked at, usually within a day) or <strong>Block</strong> them, which hides their
name from you.</p>

<h2>Contact</h2>
<p>${reach}</p>

<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of use</a></p>
</main>
</body>
</html>`;
}
