/**
 * The console page shell. Static markup only: no inline script, no inline style, no style
 * attributes, no third-party resources. All data is rendered by /assets/console.js with
 * textContent (never innerHTML), under the CSP set in router.ts.
 */
export const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0E0F13">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>Phoenix Books Admin</title>
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/console.css">
<script src="/assets/console.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>

<div id="boot" class="boot" role="status" aria-live="polite">
  <div class="spinner" aria-hidden="true"></div>
  <p id="boot-text">Opening the admin console&hellip;</p>
</div>

<div id="signin" class="signin" hidden>
  <section class="signin-card" aria-labelledby="signin-title">
    <div class="brand brand-lg">
      <svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2c1.6 4.4-.4 7.2-2.6 9.8C11.2 14.4 9 17 9 21a7 7 0 0 0 14 0c0-2.6-1-4.6-2.4-6.4.2 2-.6 3.6-2 4.4.6-3.8-.6-7-2.6-9.6C17.6 7.2 17.8 4.6 16 2Z" fill="currentColor"/></svg>
      <span>Phoenix Books</span>
    </div>
    <h1 id="signin-title">Admin console</h1>
    <p class="muted">Sign in with a one-time code sent to your admin email address.</p>
    <form id="start-form" class="stack" novalidate>
      <label class="field">
        <span>Admin email</span>
        <input id="start-email" name="email" type="email" autocomplete="email" inputmode="email" required maxlength="254">
      </label>
      <p id="identity-note" class="hint" hidden></p>
      <button id="start-button" class="btn btn-primary" type="submit">Email me a code</button>
    </form>
    <form id="verify-form" class="stack" novalidate hidden>
      <label class="field">
        <span>6-digit code</span>
        <input id="verify-code" name="code" type="text" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required>
      </label>
      <p class="hint">If this email belongs to an active admin, a code is on its way. It expires in 10 minutes.</p>
      <div class="row-actions">
        <button id="verify-button" class="btn btn-primary" type="submit">Sign in</button>
        <button id="restart-button" class="btn btn-ghost" type="button">Use a new code</button>
      </div>
    </form>
    <p id="signin-message" class="message" role="alert" hidden></p>
  </section>
</div>

<div id="shell" class="shell" hidden>
  <header class="topbar">
    <div class="brand">
      <svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M16 2c1.6 4.4-.4 7.2-2.6 9.8C11.2 14.4 9 17 9 21a7 7 0 0 0 14 0c0-2.6-1-4.6-2.4-6.4.2 2-.6 3.6-2 4.4.6-3.8-.6-7-2.6-9.6C17.6 7.2 17.8 4.6 16 2Z" fill="currentColor"/></svg>
      <span>Phoenix Books</span>
      <span class="brand-tag">Admin</span>
    </div>
    <div class="who">
      <span id="who-email" class="who-email"></span>
      <button id="signout-button" class="btn btn-ghost btn-sm" type="button">Sign out</button>
    </div>
  </header>
  <nav id="nav" class="nav" aria-label="Sections"></nav>
  <main id="main" class="main" tabindex="-1"></main>
</div>

<div id="toasts" class="toasts" aria-live="polite" aria-atomic="false"></div>
<dialog id="dialog" class="dialog" aria-labelledby="dialog-title"></dialog>
<noscript><p class="noscript">The Phoenix Books admin console needs JavaScript.</p></noscript>
</body>
</html>
`;

export const CONSOLE_ICON = String.raw`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#191B21"/><path d="M16 4c1.4 3.9-.4 6.4-2.3 8.7C11.8 15 10 17.3 10 20.8a6 6 0 0 0 12 0c0-2.3-.9-4-2.1-5.6.2 1.8-.5 3.2-1.7 3.9.5-3.3-.5-6.2-2.3-8.5C17.3 8.1 17.5 5.8 16 4Z" fill="#FF9A1F"/></svg>
`;
