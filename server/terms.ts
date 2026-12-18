/**
 * The terms of use, at /terms: the rules everyone agrees to by making an account (staying safe,
 * playing fair, no offensive names or drawing), and what happens to accounts that break them.
 * Served by the server like the privacy policy (see privacy.ts).
 */

const UPDATED = 'December 18, 2026';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function termsPage({ contact }: { contact?: string }): string {
  const reach = contact
    ? `email <a href="mailto:${esc(contact)}">${esc(contact)}</a>`
    : 'contact the person who runs this game';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Terms of use · paper.irl</title>
<style>
  :root { color-scheme: light; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color: #141414; }
  body { margin: 0; background: #f4f4f3; }
  main { max-width: 680px; margin: 0 auto; padding: 32px 20px 64px; line-height: 1.6; font-size: 16px; }
  h1 { font-size: 28px; letter-spacing: -0.01em; margin: 8px 0 4px; }
  h2 { font-size: 18px; margin: 32px 0 6px; }
  p, li { color: #333; }
  ul { padding-left: 20px; }
  li { margin: 6px 0; }
  .updated { color: #777; margin: 0 0 24px; font-size: 14px; }
  a { color: #141414; text-underline-offset: 3px; }
  .back { font-weight: 600; font-size: 15px; }
</style>
</head>
<body>
<main>
<a class="back" href="/">← Back to paper.irl</a>
<h1>Terms of use</h1>
<p class="updated">Last updated ${UPDATED}</p>

<p>paper.irl is a game played outdoors: you color the map for your team by walking, running or
riding with the game open. By making an account you agree to these rules. If you don't, please
don't make an account.</p>

<h2>Stay safe</h2>
<ul>
  <li>Watch where you're going, not the screen. Keep to safe, public places, and look out for traffic.</li>
  <li>Never use the game while driving or riding a bike. A passenger may play.</li>
  <li>Don't go onto private property or anywhere you're not allowed to be, and respect closures and
    local rules.</li>
  <li>Dress for the weather, and don't put yourself at risk to take or keep land.</li>
</ul>
<p>You play at your own risk, and you're responsible for where you go and what you do while playing.</p>

<h2>Play fair, and be decent</h2>
<ul>
  <li>No offensive, hateful or sexual usernames, and none that pass for the game's own staff.</li>
  <li>Don't draw offensive words or pictures on the map.</li>
  <li>Don't fake your location (location spoofing apps, emulators), use bots, or run more than one
    account to get ahead.</li>
  <li>Don't harass, threaten or follow other players, or try to find out who they are.</li>
  <li>Don't attack or overload the game, or try to get into other people's accounts.</li>
</ul>
<p>There is no tolerance for objectionable content or abusive players. You can report a player
from their profile (tap their name on a leaderboard), and block them so their name is hidden from
you. Reports are looked at, usually within a day. Players who break these rules can have their
name changed or their account removed, with what it drew, without warning.</p>

<h2>Your account</h2>
<p>Keep your password to yourself; you're responsible for what's done with your account. You can
delete it at any time, from the bottom of your profile. Accounts may be removed if the game
closes down. What the game keeps about you is explained in the
<a href="/privacy">privacy policy</a>.</p>

<h2>The game</h2>
<p>paper.irl is free, and provided as it is, without any promise that it will always be available,
free of mistakes, or that what you've drawn will stay on the map: other players can take it, and
the map may be cleared, for example after testing. To the extent the law allows, the people who
run paper.irl are not liable for any loss or harm from using it.</p>

<h2>Contact</h2>
<p>Questions, or something to report that the game doesn't cover? ${reach}.</p>

<h2>Changes</h2>
<p>If these terms change, this page is updated and the date at the top changes with it. Playing
after a change means you accept the new terms.</p>
</main>
</body>
</html>`;
}
