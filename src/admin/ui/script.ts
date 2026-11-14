/**
 * Console client script (served as /assets/console.js). Vanilla JS, no dependencies, no build.
 *
 * Rules this file keeps (checked by test/admin-console-ui.test.ts):
 *  - every server value reaches the page through textContent / value / a fixed URL built with
 *    encodeURIComponent: never innerHTML, outerHTML, insertAdjacentHTML, document.write or eval;
 *  - no inline styles (only classes and CSSOM setProperty, which the CSP allows);
 *  - writes send JSON with the per-session CSRF header; the browser adds the exact Origin.
 * It is written without template literals so it can live inside a String.raw module.
 */
export const CONSOLE_JS = String.raw`(function () {
  'use strict';

  var BASE = '/v1/admin';
  var S = { session: null, csrf: null, identity: null, accessMode: null, email: '', section: null, bookCache: null, gen: 0, view: 0, ctl: null };
  /** One cancellable announcement run per announcement id (module state, not a button's). */
  var RUNS = {};
  var MAX_NO_PROGRESS = 5;
  /** A promise that never settles: how results from an earlier session generation are dropped. */
  function stale() { return new Promise(function () {}); }
  function newController() { return typeof AbortController === 'function' ? new AbortController() : null; }
  S.ctl = newController();

  var MESSAGES = {
    rate_limited: 'Too many attempts. Wait a few minutes and try again.',
    invalid_code: 'That code is not valid any more. Check it, or ask for a new one.',
    invalid_code_format: 'Enter the 6-digit code from the email.',
    invalid_email: 'Enter a valid email address.',
    email_unavailable: 'Email is not configured for this deployment, so nothing can be sent.',
    access_denied: 'Cloudflare Access did not accept this request. Reload the page to sign in to Access again.',
    csrf_failed: 'Your console token is out of date. Reload the page and try again.',
    origin_mismatch: 'This request did not come from the console page.',
    json_required: 'The request was not sent as JSON.',
    admin_session_required: 'Your admin session has ended. Sign in again.',
    not_an_active_admin: 'This account is not an active admin.',
    identity_mismatch: 'That email does not match your Cloudflare Access sign-in.',
    cannot_change_self: 'You cannot revoke or demote your own account.',
    last_admin: 'This is the last active admin. Make someone else an admin first.',
    already_revoked: 'That member is already revoked.',
    not_revoked: 'That member is not revoked.',
    role_unchanged: 'That member already has this role.',
    member_exists: 'Someone with this email is already a member.',
    invitation_not_pending: 'Only pending invitations can be revoked.',
    not_publishable: 'Only books that are ready (or were unpublished) can be published.',
    not_published: 'That book is not published.',
    request_withdrawn: 'The member withdrew this request.',
    request_changed_retry: 'The request changed meanwhile. Reload and try again.',
    duplicate_active_request: 'The member already has an active request for this title.',
    unknown_book: 'That book does not exist.',
    nothing_to_change: 'Nothing was changed.',
    already_announced: 'Some of these books were already announced.',
    book_not_published: 'Only published books can be announced.',
    no_recipients: 'No active member has new-title emails switched on.',
    too_many_recipients: 'There are more recipients than one announcement may have.',
    daily_email_cap: 'This would go over today’s email budget.',
    sign_in_unavailable_retry: 'Sign-in hit a temporary problem. Try the same code again.',
    media_unavailable: 'The media source did not answer.',
    not_found: 'Not found. It may have been removed.',
    internal_error: 'Something went wrong on the server.',
    network: 'Could not reach the server. Check your connection and try again.'
  };

  var ACTIONS = {
    'invitation.created': 'Created an invitation',
    'invitation.revoked': 'Revoked an invitation',
    'invitation.redeemed': 'Joined with an invitation',
    'invitation.emailed': 'Emailed an invitation',
    'invitation.email_failed': 'Invitation email failed',
    'member.revoked': 'Revoked a member',
    'member.reinstated': 'Reinstated a member',
    'member.role_set': 'Changed a member’s role',
    'member.bootstrap_admin': 'Created the first admin',
    'session.created': 'Signed in to the app',
    'admin.session_created': 'Signed in to the console',
    'admin.signed_out': 'Signed out of the console',
    'book.created': 'Added a draft book',
    'book.ready': 'Marked a book ready',
    'book.published': 'Published a book',
    'book.unpublished': 'Unpublished a book',
    'book.ingest_failed': 'Book ingest failed',
    'book.metadata_updated': 'Edited book details',
    'request.created': 'Requested a book',
    'request.withdrawn': 'Withdrew a request',
    'request.updated': 'Updated a request',
    'announcement.created': 'Started an announcement',
    'announcement.completed': 'Finished an announcement'
  };

  var SECTIONS = [
    { id: 'overview', label: 'Overview', render: renderOverview },
    { id: 'invitations', label: 'Invitations', render: renderInvitations },
    { id: 'members', label: 'Members', render: renderMembers },
    { id: 'books', label: 'Books', render: renderBooks },
    { id: 'requests', label: 'Requests', render: renderRequests },
    { id: 'announcements', label: 'Announcements', render: renderAnnouncements },
    { id: 'activity', label: 'Activity', render: renderActivity }
  ];

  var COVER_COLOURS = ['#3A2A1A', '#2B3442', '#3B2433', '#24382F', '#3D3020', '#2E2A44', '#40261F', '#1F3640'];

  // ------------------------------------------------------------------ DOM helpers

  function byId(id) { return document.getElementById(id); }

  function append(el, children) {
    for (var i = 0; i < children.length; i++) {
      var c = children[i];
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) { append(el, c); continue; }
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  }

  /** Creates an element. Text only ever goes in through textContent / text nodes. */
  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === undefined || v === null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = String(v);
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = String(v);
        else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'readOnly' || k === 'required') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      });
    }
    return append(el, Array.prototype.slice.call(arguments, 2));
  }

  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  function pill(text, tone) { return h('span', { class: 'pill' + (tone ? ' pill-' + tone : ''), text: text }); }

  function spinnerRow(text) { return h('div', { class: 'loading', role: 'status' }, h('div', { class: 'spinner', 'aria-hidden': 'true' }), h('span', { text: text || 'Loading…' })); }

  function empty(title, text, action) {
    return h('div', { class: 'empty' }, h('p', { class: 'empty-title', text: title }), text ? h('p', { text: text }) : null, action || null);
  }

  function sectionHead(title, text, actions) {
    return h('div', { class: 'section-head' },
      h('div', null, h('h1', { id: 'section-title', tabindex: '-1', text: title }), text ? h('p', { class: 'muted', text: text }) : null),
      actions ? h('div', { class: 'row-actions' }, actions) : null);
  }

  // ------------------------------------------------------------------ formatting

  function fmtDate(ms) {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) { return new Date(ms).toISOString(); }
  }
  function fmtDay(ms) {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' }); } catch (e) { return new Date(ms).toISOString().slice(0, 10); }
  }
  function ago(ms) {
    if (!ms) return 'never';
    var s = Math.round((Date.now() - ms) / 1000);
    if (s < 0) return 'in ' + fmtDate(ms);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    if (s < 86400 * 14) return Math.round(s / 86400) + ' d ago';
    return fmtDay(ms);
  }
  function fmtBytes(n) {
    if (!n) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }
  function fmtDuration(sec) {
    if (!sec) return '—';
    var m = Math.round(sec / 60);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  var STATUS_TONES = {
    published: 'success', ready: 'accent', draft: '', ingesting: 'accent', failed: 'danger', unpublished: '',
    pending: 'accent', redeemed: 'success', revoked: 'danger', expired: '',
    active: 'success', admin: 'primary', listener: '',
    open: 'accent', planned: 'primary', added: 'success', declined: 'danger', withdrawn: ''
  };
  function statusPill(status) { return pill(status, STATUS_TONES[status]); }

  // ------------------------------------------------------------------ API

  function messageFor(err) {
    var code = err && err.code ? err.code : 'internal_error';
    var m = MESSAGES[code] || ('The request failed (' + code + ').');
    var d = err && err.data;
    if (code === 'daily_email_cap' && d && typeof d.remainingToday === 'number') {
      m += ' ' + plural(d.recipients, 'recipient', 'recipients') + ' but only ' + d.remainingToday + ' of ' + d.dailyCap + ' console emails are left today (UTC). Try again tomorrow.';
    }
    if (code === 'invalid_field' && d && d.field) m = 'Check the ' + d.field + ' field.';
    return m;
  }

  /**
   * Every request captures the session generation. A response (or failure) that arrives after a
   * sign-out, session expiry or sign-in reset is discarded untouched: its callbacks never run, so
   * nothing privileged can reappear. Outstanding requests are also aborted on reset.
   */
  function api(method, path, body) {
    var gen = S.gen;
    var headers = { accept: 'application/json' };
    var init = { method: method, headers: headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
    if (S.ctl) init.signal = S.ctl.signal;
    if (method !== 'GET' && method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      if (S.csrf) headers['x-phoenix-csrf'] = S.csrf;
      init.body = JSON.stringify(body || {});
    }
    return fetch(BASE + path, init).then(function (res) {
      if (gen !== S.gen) return stale();
      return res.text().then(function (text) {
        if (gen !== S.gen) return stale();
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (res.ok) return data;
        var err = new Error('request failed');
        err.code = (data && typeof data.error === 'string') ? data.error : ('http_' + res.status);
        err.status = res.status;
        err.data = data;
        if (res.status === 401 && err.code === 'admin_session_required' && S.session) {
          showSignIn(MESSAGES.admin_session_required);
          return stale();
        }
        throw err;
      });
    }, function () {
      if (gen !== S.gen) return stale();
      var e = new Error('network'); e.code = 'network'; throw e;
    });
  }

  function toast(text, isError) {
    var el = h('div', { class: 'toast' + (isError ? ' error' : ''), role: isError ? 'alert' : 'status', text: text });
    byId('toasts').appendChild(el);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, isError ? 8000 : 4500);
  }

  /** Shows a spinner in container, then the built content, or an error with Retry. */
  function loadInto(container, load, build) {
    var view = S.view;
    clear(container).appendChild(spinnerRow());
    return load().then(function (data) {
      if (view !== S.view) return; // the admin has moved on; do not build into a stale view
      clear(container);
      append(container, [build(data)]);
    }, function (err) {
      if (view !== S.view) return;
      clear(container).appendChild(h('div', { class: 'error-box card', role: 'alert' },
        h('p', { text: messageFor(err) }),
        h('button', { class: 'btn btn-sm', type: 'button', text: 'Try again', onclick: function () { loadInto(container, load, build); } })));
    });
  }

  // ------------------------------------------------------------------ dialogs

  var dialog = null;
  function openDialog(title, content, actions) {
    dialog = byId('dialog');
    clear(dialog);
    dialog.appendChild(h('div', { class: 'dialog-body' },
      h('h2', { id: 'dialog-title', text: title }),
      content,
      h('div', { class: 'dialog-actions' }, actions || h('button', { class: 'btn', type: 'button', text: 'Close', onclick: closeDialog }))));
    if (!dialog.open) dialog.showModal();
    return dialog;
  }
  /** Closing always empties the dialog, so codes and forms never linger in the DOM. */
  function closeDialog() {
    var d = byId('dialog');
    if (d.open) d.close();
    clear(d);
  }

  /** Removes everything privileged from the page (sign-out, expired session, failed auth). */
  function resetPrivileged() {
    // New generation: every outstanding request's result is dropped, and the requests aborted.
    S.gen += 1;
    S.view += 1;
    if (S.ctl) S.ctl.abort();
    S.ctl = newController();
    stopAllRuns();
    S.session = null;
    S.csrf = null;
    S.bookCache = null;
    closeDialog();
    Array.prototype.forEach.call(document.querySelectorAll('dialog'), function (d) {
      if (d.id !== 'dialog') { if (d.open) d.close(); if (d.parentNode) d.parentNode.removeChild(d); }
    });
    clear(byId('main'));
    clear(byId('nav'));
    clear(byId('toasts'));
    byId('who-email').textContent = '';
    byId('verify-code').value = '';
  }

  /** A separate confirm dialog that can sit above the main dialog. Resolves true/false. */
  function confirmAction(title, text, confirmLabel, danger) {
    return new Promise(function (resolve) {
      var d = h('dialog', { class: 'dialog', 'aria-labelledby': 'confirm-title' });
      var done = function (v) { if (d.open) d.close(); if (d.parentNode) d.parentNode.removeChild(d); resolve(v); };
      var ok = h('button', { class: 'btn ' + (danger ? 'btn-danger' : 'btn-primary'), type: 'button', text: confirmLabel, onclick: function () { done(true); } });
      d.appendChild(h('div', { class: 'dialog-body' },
        h('h2', { id: 'confirm-title', text: title }),
        h('p', { text: text }),
        h('div', { class: 'dialog-actions' },
          h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancel', onclick: function () { done(false); } }),
          ok)));
      d.addEventListener('cancel', function (e) { e.preventDefault(); done(false); });
      document.body.appendChild(d);
      d.showModal();
      ok.focus();
    });
  }

  /**
   * Runs a mutation with a busy button, a toast, and a refresh. The follow-up ("after") belongs
   * to the view the admin was on when the action started: if they have navigated away since, it
   * is skipped, so a late response can neither rebuild a section they left nor start anything.
   */
  function act(button, work, success, after) {
    var view = S.view;
    if (button) button.disabled = true;
    return work().then(function (result) {
      if (success) toast(typeof success === 'function' ? success(result) : success);
      if (after && view === S.view) after(result);
      return result;
    }, function (err) {
      toast(messageFor(err), true);
    }).then(function (r) { if (button) button.disabled = false; return r; });
  }

  // ------------------------------------------------------------------ sign-in

  function showOnly(id) {
    ['boot', 'signin', 'shell'].forEach(function (x) { byId(x).hidden = x !== id; });
  }

  function signinMessage(text, ok) {
    var el = byId('signin-message');
    el.hidden = !text;
    el.textContent = text || '';
    el.className = 'message' + (ok ? ' ok' : '');
  }

  function showSignIn(message) {
    resetPrivileged();
    showOnly('signin');
    var email = byId('start-email');
    var note = byId('identity-note');
    if (S.identity) {
      email.value = S.identity;
      email.readOnly = true;
      note.hidden = false;
      note.textContent = 'Signed in to Cloudflare Access as ' + S.identity + '. The code goes to this address.';
    } else {
      email.readOnly = false;
      note.hidden = S.accessMode !== 'none-local-only';
      note.textContent = 'Local development mode: the Cloudflare Access check is off on this loopback address.';
    }
    byId('start-form').hidden = false;
    byId('verify-form').hidden = true;
    signinMessage(message || '', false);
    (email.readOnly ? byId('start-button') : email).focus();
  }

  /**
   * Signed out only once the server confirms it revoked the session. Otherwise the cookie may
   * still be valid, so the page says so, persistently, with Retry.
   */
  function signOut() {
    var btn = byId('signout-button');
    btn.disabled = true;
    closeDialog();
    api('POST', '/auth/sign-out', {}).then(function () {
      showSignIn('');
      signinMessage('You are signed out.', true);
    }, function (err) {
      if (!S.session) return; // the session had already ended; the sign-in screen is showing
      var retry = h('button', { class: 'btn btn-primary', type: 'button', text: 'Try again', onclick: signOut });
      openDialog('Sign-out did not complete', h('div', { class: 'stack' },
        h('p', { class: 'message', role: 'alert', text: 'The server did not confirm the sign-out, so this browser may still be signed in. ' + messageFor(err) }),
        h('p', { class: 'muted', text: 'Try again, or close this browser window if you are on a shared computer.' })),
        [h('button', { class: 'btn', type: 'button', text: 'Close', onclick: closeDialog }), retry]);
    }).then(function () { btn.disabled = false; });
  }

  function wireSignIn() {
    byId('start-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var email = byId('start-email').value.trim();
      if (!email) { signinMessage(MESSAGES.invalid_email); return; }
      var btn = byId('start-button');
      btn.disabled = true;
      signinMessage('');
      api('POST', '/auth/start', { email: email }).then(function () {
        S.email = email;
        byId('start-form').hidden = true;
        byId('verify-form').hidden = false;
        byId('verify-code').value = '';
        byId('verify-code').focus();
      }, function (err) { signinMessage(messageFor(err)); }).then(function () { btn.disabled = false; });
    });
    byId('verify-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var code = byId('verify-code').value.replace(/\s+/g, '');
      if (!/^\d{6}$/.test(code)) { signinMessage(MESSAGES.invalid_code_format); return; }
      var btn = byId('verify-button');
      btn.disabled = true;
      signinMessage('');
      api('POST', '/auth/verify', { email: S.email, code: code }).then(function () {
        return api('GET', '/session');
      }).then(function (s) {
        if (s && s.signedIn) enterShell(s); else signinMessage(MESSAGES.admin_session_required);
      }, function (err) { signinMessage(messageFor(err)); }).then(function () { btn.disabled = false; });
    });
    byId('restart-button').addEventListener('click', function () { showSignIn(''); });
    byId('signout-button').addEventListener('click', signOut);
    // Esc or any other close of the main dialog also wipes its contents.
    byId('dialog').addEventListener('close', function () { clear(byId('dialog')); });
  }

  // ------------------------------------------------------------------ shell and navigation

  function enterShell(s) {
    resetPrivileged();
    S.session = s;
    S.csrf = s.csrfToken;
    byId('who-email').textContent = s.admin.email;
    var nav = clear(byId('nav'));
    SECTIONS.forEach(function (sec) {
      nav.appendChild(h('button', { class: 'nav-item', type: 'button', 'data-section': sec.id, onclick: function () { go(sec.id); } },
        h('span', { text: sec.label }), h('span', { class: 'badge', 'data-badge': sec.id, hidden: true })));
    });
    showOnly('shell');
    navigate();
    refreshBadges();
  }

  function go(id) {
    if (location.hash === '#' + id) navigate(); else location.hash = id;
  }

  function navigate() {
    if (!S.session) return;
    // Leaving (or re-rendering) a section stops any announcement run and drops pending loads.
    S.view += 1;
    stopAllRuns();
    var id = (location.hash || '').replace(/^#/, '');
    var section = SECTIONS.filter(function (x) { return x.id === id; })[0] || SECTIONS[0];
    S.section = section.id;
    Array.prototype.forEach.call(document.querySelectorAll('.nav-item'), function (b) {
      if (b.getAttribute('data-section') === section.id) {
        b.setAttribute('aria-current', 'page');
        if (b.scrollIntoView) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } else {
        b.removeAttribute('aria-current');
      }
    });
    var main = clear(byId('main'));
    document.title = section.label + ' · Phoenix Books Admin';
    section.render(main);
    var heading = byId('section-title');
    if (heading) heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  function setBadge(id, n) {
    var b = document.querySelector('[data-badge="' + id + '"]');
    if (!b) return;
    b.hidden = !n;
    b.textContent = n ? String(n) : '';
    b.setAttribute('aria-label', n ? n + ' need attention' : '');
  }

  function refreshBadges() {
    api('GET', '/overview').then(function (o) {
      setBadge('requests', o.requests.open);
      setBadge('announcements', o.unannouncedBooks);
      setBadge('books', o.books.ready);
    }, function () {});
  }

  // ------------------------------------------------------------------ covers

  function colourFor(text) {
    var hash = 0;
    for (var i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return COVER_COLOURS[hash % COVER_COLOURS.length];
  }

  function cover(book, small) {
    var box = h('div', { class: 'cover' + (small ? ' cover-sm' : '') });
    var typographic = function () {
      clear(box);
      var t = h('div', { class: 'cover-type' }, h('span', { class: 'cover-type-title', text: book.title }), h('span', { class: 'cover-type-author', text: book.author }));
      t.style.setProperty('background', colourFor(book.title || book.id));
      box.appendChild(t);
    };
    if (book.hasCover) {
      var img = h('img', { alt: '', loading: 'lazy', decoding: 'async', src: BASE + '/books/' + encodeURIComponent(book.id) + '/cover' });
      img.addEventListener('error', typographic);
      box.appendChild(img);
    } else {
      typographic();
    }
    return box;
  }

  // ------------------------------------------------------------------ Overview

  function stat(value, label, attention, onclick) {
    var el = h(onclick ? 'button' : 'div', { class: 'stat' + (attention ? ' attention' : ''), type: onclick ? 'button' : null, onclick: onclick || null },
      h('span', { class: 'stat-value', text: value }), h('span', { class: 'stat-label', text: label }));
    if (onclick) el.classList.add('btn-reset');
    return el;
  }

  function activityItem(a) {
    var who = a.actorEmail || (a.actor === 'operator' ? 'Operator CLI' : a.actor === 'system' ? 'System' : a.actor);
    return h('div', { class: 'item' },
      h('div', { class: 'item-main' },
        h('span', { class: 'item-title', text: ACTIONS[a.action] || a.action }),
        h('span', { class: 'item-meta' }, h('span', { text: who }), a.subject ? h('span', { text: a.subject }) : null, a.detail ? h('span', { text: detailText(a.detail) }) : null)),
      h('span', { class: 'muted', title: fmtDate(a.at), text: ago(a.at) }));
  }

  function detailText(d) {
    if (!d || typeof d !== 'object') return '';
    return Object.keys(d).slice(0, 4).map(function (k) {
      var v = d[k];
      if (Array.isArray(v)) v = v.length + ' items';
      else if (v && typeof v === 'object') v = '…';
      else if (k.slice(-2) === 'At' && typeof v === 'number') v = fmtDay(v);
      return k + ': ' + String(v);
    }).join(' · ');
  }

  function renderOverview(main) {
    main.appendChild(sectionHead('Overview', 'The library at a glance.', [
      h('button', { class: 'btn btn-primary', type: 'button', text: 'Invite someone', onclick: function () { go('invitations'); } }),
      h('button', { class: 'btn', type: 'button', text: 'Announce new books', onclick: function () { go('announcements'); } })
    ]));
    var body = h('div');
    main.appendChild(body);
    loadInto(body, function () { return api('GET', '/overview'); }, function (o) {
      var openRequests = o.requests.open + o.requests.planned;
      return [
        h('div', { class: 'grid-stats' },
          stat(o.members.active, 'Active members'),
          stat(o.invitations.pending, 'Pending invitations'),
          stat(o.books.published, 'Published books'),
          stat(o.books.ready, 'Ready to publish', o.books.ready > 0),
          stat(openRequests, 'Open requests', o.requests.open > 0),
          stat(o.unannouncedBooks, 'Not yet announced', o.unannouncedBooks > 0),
          stat(o.email.sentToday + ' / ' + o.email.dailyCap, 'Console emails today (UTC)')),
        h('div', { class: 'two-col' },
          h('section', { class: 'card' },
            h('div', { class: 'card-title' }, h('h2', { text: 'Books by status' })),
            h('dl', { class: 'kv' }, ['published', 'ready', 'unpublished', 'ingesting', 'draft', 'failed'].map(function (k) {
              return [h('dt', { text: k }), h('dd', { text: String(o.books[k] || 0) })];
            }))),
          h('section', { class: 'card' },
            h('div', { class: 'card-title' }, h('h2', { text: 'Service' })),
            h('dl', { class: 'kv' },
              h('dt', { text: 'Email' }), h('dd', { text: o.email.available ? 'Available (' + o.email.transport + ')' : 'Not configured' }),
              h('dt', { text: 'Push alerts' }), h('dd', { text: o.push.delivery === 'disabled' ? 'Disabled (' + plural(o.push.pendingEvents, 'event', 'events') + ' waiting)' : o.push.delivery }),
              h('dt', { text: 'Active admins' }), h('dd', { text: String(o.members.activeAdmins) }),
              h('dt', { text: 'Revoked members' }), h('dd', { text: String(o.members.revoked) })))),
        h('section', { class: 'card' },
          h('div', { class: 'card-title' }, h('h2', { text: 'Recent activity' }), h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'See all', onclick: function () { go('activity'); } })),
          o.recentActivity.length ? h('div', { class: 'list' }, o.recentActivity.map(activityItem)) : empty('Nothing yet', 'Changes made here or with the operator appear in this list.'))
      ];
    });
  }

  // ------------------------------------------------------------------ Invitations

  function renderInvitations(main) {
    main.appendChild(sectionHead('Invitations', 'Invite a listener by email. Each code works once, for that address only.'));
    var emailInput = h('input', { type: 'email', id: 'invite-email', autocomplete: 'off', inputmode: 'email', maxlength: '254', required: true });
    var days = h('select', { id: 'invite-days' }, [1, 3, 7, 14, 30].map(function (d) { return h('option', { value: d, selected: d === 7, text: plural(d, 'day', 'days') }); }));
    var send = h('input', { type: 'checkbox', id: 'invite-send', checked: !!S.session.emailAvailable, disabled: !S.session.emailAvailable });
    var submit = h('button', { class: 'btn btn-primary', type: 'submit', text: 'Create invitation' });
    var form = h('form', { class: 'card stack', novalidate: true },
      h('h2', { text: 'New invitation' }),
      h('div', { class: 'two-col' },
        h('label', { class: 'field', for: 'invite-email' }, h('span', { text: 'Email address' }), emailInput),
        h('label', { class: 'field', for: 'invite-days' }, h('span', { text: 'Valid for' }), days)),
      h('label', { class: 'check', for: 'invite-send' }, send, h('span', { text: S.session.emailAvailable ? 'Email the invitation with first sign-in steps' : 'Emailing is unavailable (email is not configured); copy the code instead' })),
      h('div', { class: 'row-actions' }, submit, h('span', { class: 'hint', text: 'The code is shown once. If it is lost, revoke it and invite again.' })));
    var listBox = h('div');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var email = emailInput.value.trim();
      if (!email) { toast(MESSAGES.invalid_email, true); emailInput.focus(); return; }
      act(submit, function () { return api('POST', '/invitations', { email: email, days: Number(days.value), sendEmail: send.checked }); }, null, function (r) {
        emailInput.value = '';
        showInvitationCode(r);
        loadList();
      });
    });
    var filter = 'pending';
    var cache = null;
    function draw() {
      var items = cache.items.filter(function (i) { return filter === 'all' || i.status === filter; });
      var chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter invitations' }, ['pending', 'all'].map(function (f) {
        return h('button', { class: 'chip', type: 'button', 'aria-pressed': String(filter === f), text: f === 'all' ? 'All' : 'Pending', onclick: function () { filter = f; clear(listBox).appendChild(draw()); } });
      }));
      return [h('div', { class: 'toolbar' }, chips),
        items.length ? h('div', { class: 'list' }, items.map(function (inv) {
          var revoke = inv.status === 'pending' ? h('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Revoke' }) : null;
          if (revoke) revoke.addEventListener('click', function () {
            confirmAction('Revoke this invitation?', 'The code for ' + inv.email + ' will stop working immediately.', 'Revoke invitation', true).then(function (ok) {
              if (ok) act(revoke, function () { return api('POST', '/invitations/' + encodeURIComponent(inv.id) + '/revoke', {}); }, 'Invitation revoked.', loadList);
            });
          });
          return h('div', { class: 'item' },
            h('div', { class: 'item-main' },
              h('span', { class: 'item-title', text: inv.email }),
              h('span', { class: 'item-meta' }, statusPill(inv.status),
                h('span', { text: 'Created ' + fmtDay(inv.createdAt) }),
                h('span', { text: inv.status === 'redeemed' ? 'Joined ' + fmtDay(inv.redeemedAt) : inv.status === 'revoked' ? 'Revoked ' + fmtDay(inv.revokedAt) : (inv.status === 'expired' ? 'Expired ' : 'Expires ') + fmtDate(inv.expiresAt) }),
                h('span', { text: inv.invitedBy ? 'by ' + (inv.invitedBy.email || inv.invitedBy.id) : 'by the operator' }))),
            h('div', { class: 'item-actions' }, revoke));
        })) : h('div', { class: 'list' }, empty(filter === 'pending' ? 'No pending invitations' : 'No invitations yet', 'Create one above.'))];
    }
    function loadList() {
      loadInto(listBox, function () { return api('GET', '/invitations'); }, function (data) { cache = data; return draw(); });
    }
    main.appendChild(form);
    main.appendChild(h('h2', { class: 'spaced', text: 'Invitations' }));
    main.appendChild(listBox);
    loadList();
  }

  function showInvitationCode(r) {
    var code = h('div', { class: 'code-box', text: r.code });
    var copy = h('button', { class: 'btn btn-primary', type: 'button', text: 'Copy code' });
    copy.addEventListener('click', function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(r.code).then(function () { toast('Code copied.'); }, function () { toast('Copy failed; select the code and copy it.', true); });
      } else {
        toast('Select the code and copy it.', true);
      }
    });
    var emailLine = r.email.status === 'sent' ? h('p', { class: 'message ok', text: 'The invitation email was accepted by the email provider for ' + r.invitation.email + '.' })
      : r.email.status === 'not_requested' ? h('p', { class: 'muted', text: 'No email was sent. Give the code to ' + r.invitation.email + ' yourself.' })
      : h('p', { class: 'message', text: 'The invitation exists, but the email was not sent (' + (r.email.reason || 'unknown') + '). Give the code to ' + r.invitation.email + ' yourself, or revoke it.' });
    openDialog('Invitation created', h('div', { class: 'stack' },
      h('p', { text: 'Invitation code for ' + r.invitation.email + ', valid until ' + fmtDate(r.invitation.expiresAt) + ':' }),
      code,
      h('p', { class: 'notice', text: 'This is the only time the code is shown. It is not stored and cannot be shown again.' }),
      emailLine),
      [copy, h('button', { class: 'btn', type: 'button', text: 'Done', onclick: closeDialog })]);
  }

  // ------------------------------------------------------------------ Members

  function renderMembers(main) {
    main.appendChild(sectionHead('Members', 'Everyone with access to the library.'));
    var search = h('input', { type: 'search', placeholder: 'Search by email or name', 'aria-label': 'Search members' });
    var listBox = h('div');
    var cache = null;
    function draw() {
      var q = search.value.trim().toLowerCase();
      var items = cache.items.filter(function (m) { return !q || m.email.indexOf(q) !== -1 || (m.displayName || '').toLowerCase().indexOf(q) !== -1; });
      if (!items.length) return h('div', { class: 'list' }, empty('No members match', q ? 'Try a different search.' : 'Invite someone to get started.'));
      return h('div', { class: 'list' }, items.map(memberItem));
    }
    function memberItem(m) {
      var self = m.id === S.session.admin.id;
      var actions = [];
      if (!self) {
        if (m.status === 'active') {
          var roleBtn = h('button', { class: 'btn btn-sm', type: 'button', text: m.role === 'admin' ? 'Make listener' : 'Make admin' });
          roleBtn.addEventListener('click', function () {
            var next = m.role === 'admin' ? 'listener' : 'admin';
            var text = next === 'admin' ? m.email + ' will be able to use this console (after Cloudflare Access also allows them) and manage everything here.' : m.email + ' will lose admin rights and be signed out of this console.';
            confirmAction(next === 'admin' ? 'Make admin?' : 'Remove admin rights?', text, next === 'admin' ? 'Make admin' : 'Make listener', next !== 'admin').then(function (ok) {
              if (ok) act(roleBtn, function () { return api('POST', '/members/' + encodeURIComponent(m.id) + '/role', { role: next }); }, 'Role updated.', load);
            });
          });
          var revokeBtn = h('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Revoke' });
          revokeBtn.addEventListener('click', function () {
            confirmAction('Revoke ' + m.email + '?', 'They lose access immediately: every app session and download grant ends. You can reinstate them later.', 'Revoke access', true).then(function (ok) {
              if (ok) act(revokeBtn, function () { return api('POST', '/members/' + encodeURIComponent(m.id) + '/revoke', {}); }, 'Member revoked.', load);
            });
          });
          actions.push(roleBtn, revokeBtn);
        } else {
          var reinstate = h('button', { class: 'btn btn-sm', type: 'button', text: 'Reinstate' });
          reinstate.addEventListener('click', function () {
            confirmAction('Reinstate ' + m.email + '?', 'They can sign in again with an emailed code.', 'Reinstate', false).then(function (ok) {
              if (ok) act(reinstate, function () { return api('POST', '/members/' + encodeURIComponent(m.id) + '/reinstate', {}); }, 'Member reinstated.', load);
            });
          });
          actions.push(reinstate);
        }
      }
      return h('div', { class: 'item' },
        h('div', { class: 'item-main' },
          h('span', { class: 'item-title' }, m.displayName ? m.displayName + ' · ' : '', m.email, self ? h('span', { class: 'you', text: '  (you)' }) : null),
          h('span', { class: 'item-meta' }, statusPill(m.status), statusPill(m.role),
            h('span', { text: 'Joined ' + fmtDay(m.createdAt) }),
            h('span', { text: 'App last seen ' + ago(m.lastSeenAt) }),
            h('span', { text: m.newTitlesEmail ? 'New-title emails on' : 'New-title emails off' }))),
        h('div', { class: 'item-actions' }, actions));
    }
    function load() { loadInto(listBox, function () { return api('GET', '/members'); }, function (d) { cache = d; return draw(); }); }
    search.addEventListener('input', function () { if (cache) clear(listBox).appendChild(draw()); });
    main.appendChild(h('div', { class: 'toolbar' }, search));
    main.appendChild(listBox);
    load();
  }

  // ------------------------------------------------------------------ Books

  var BOOK_FILTERS = [['all', 'All'], ['published', 'Published'], ['ready', 'Ready'], ['unpublished', 'Unpublished'], ['other', 'In progress']];

  function renderBooks(main) {
    main.appendChild(sectionHead('Books', 'Every book in the catalogue, in any state. Open one to edit or publish it.'));
    var search = h('input', { type: 'search', placeholder: 'Search title, author or narrator', 'aria-label': 'Search books' });
    var filter = 'all';
    var cache = null;
    var chipBox = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter books' });
    var gridBox = h('div');
    function drawChips() {
      clear(chipBox);
      BOOK_FILTERS.forEach(function (f) {
        chipBox.appendChild(h('button', { class: 'chip', type: 'button', 'aria-pressed': String(filter === f[0]), text: f[1], onclick: function () { filter = f[0]; drawChips(); clear(gridBox).appendChild(draw()); } }));
      });
    }
    function draw() {
      var q = search.value.trim().toLowerCase();
      var items = cache.items.filter(function (b) {
        var inFilter = filter === 'all' || b.status === filter || (filter === 'other' && ['draft', 'ingesting', 'failed'].indexOf(b.status) !== -1);
        var hay = (b.title + ' ' + b.author + ' ' + b.narrator + ' ' + b.id).toLowerCase();
        return inFilter && (!q || hay.indexOf(q) !== -1);
      });
      if (!items.length) return h('div', { class: 'list' }, empty(cache.items.length ? 'No books match' : 'No books yet', cache.items.length ? 'Try another search or filter.' : 'Books are added with the ingest toolkit and the operator; they then appear here to publish.'));
      return h('div', { class: 'book-grid' }, items.map(function (b) {
        return h('button', { class: 'book', type: 'button', 'aria-label': b.title + ' by ' + b.author + ', ' + b.status, onclick: function () { openBook(b.id, load); } },
          cover(b, false), h('span', { class: 'book-title', text: b.title }), h('span', { class: 'book-author', text: b.author }),
          h('span', { class: 'book-meta' }, b.status !== 'published' ? statusPill(b.status) : null,
            h('span', { class: 'hint', text: fmtDuration(b.durationSec) + ' · ' + fmtBytes(b.totalBytes) + (b.announcedAt ? ' · announced' : '') })));
      }));
    }
    function load() { loadInto(gridBox, function () { return api('GET', '/books'); }, function (d) { cache = d; S.bookCache = d.items; return draw(); }); }
    search.addEventListener('input', function () { if (cache) clear(gridBox).appendChild(draw()); });
    drawChips();
    main.appendChild(h('div', { class: 'toolbar' }, search, chipBox));
    main.appendChild(gridBox);
    load();
  }

  function openBook(id, onChange) {
    var box = h('div', null, spinnerRow());
    openDialog('Book', box);
    api('GET', '/books/' + encodeURIComponent(id)).then(function (r) { drawBook(r.book, box, onChange); }, function (err) { clear(box).appendChild(h('p', { class: 'message', text: messageFor(err) })); });
  }

  function drawBook(b, box, onChange) {
    byId('dialog-title').textContent = b.title;
    var title = h('input', { type: 'text', id: 'book-title', value: b.title, maxlength: '300', required: true });
    var author = h('input', { type: 'text', id: 'book-author', value: b.author, maxlength: '300', required: true });
    var narrator = h('input', { type: 'text', id: 'book-narrator', value: b.narrator, maxlength: '300' });
    var description = h('textarea', { id: 'book-description', maxlength: '5000' });
    description.value = b.description || '';
    var save = h('button', { class: 'btn btn-primary', type: 'submit', text: 'Save details' });
    var form = h('form', { class: 'stack', novalidate: true },
      h('label', { class: 'field', for: 'book-title' }, h('span', { text: 'Title' }), title),
      h('label', { class: 'field', for: 'book-author' }, h('span', { text: 'Author' }), author),
      h('label', { class: 'field', for: 'book-narrator' }, h('span', { text: 'Narrator' }), narrator),
      h('label', { class: 'field', for: 'book-description' }, h('span', { text: 'Description' }), description),
      h('div', { class: 'row-actions' }, save));
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var patch = {};
      if (title.value !== b.title) patch.title = title.value;
      if (author.value !== b.author) patch.author = author.value;
      if (narrator.value !== b.narrator) patch.narrator = narrator.value;
      if (description.value !== (b.description || '')) patch.description = description.value;
      if (!Object.keys(patch).length) { toast(MESSAGES.nothing_to_change); return; }
      act(save, function () { return api('PATCH', '/books/' + encodeURIComponent(b.id), patch); }, 'Book details saved.', function (r) { drawBook(r.book, box, onChange); if (onChange) onChange(); });
    });
    var actions = [];
    if (b.status === 'ready' || b.status === 'unpublished') {
      var publish = h('button', { class: 'btn btn-primary', type: 'button', text: 'Publish' });
      publish.addEventListener('click', function () {
        confirmAction('Publish “' + b.title + '”?', 'Every active member will see it in the library and can download it. Announce it by email afterwards from Announcements.', 'Publish', false).then(function (ok) {
          if (ok) act(publish, function () { return api('POST', '/books/' + encodeURIComponent(b.id) + '/publish', {}); }, 'Book published.', function (r) { drawBook(r.book, box, onChange); if (onChange) onChange(); refreshBadges(); });
        });
      });
      actions.push(publish);
    }
    if (b.status === 'published') {
      var unpublish = h('button', { class: 'btn btn-danger', type: 'button', text: 'Unpublish' });
      unpublish.addEventListener('click', function () {
        confirmAction('Unpublish “' + b.title + '”?', 'Members stop seeing it and outstanding download grants end. Books already downloaded to phones stay there.', 'Unpublish', true).then(function (ok) {
          if (ok) act(unpublish, function () { return api('POST', '/books/' + encodeURIComponent(b.id) + '/unpublish', {}); }, 'Book unpublished.', function (r) { drawBook(r.book, box, onChange); if (onChange) onChange(); });
        });
      });
      actions.push(unpublish);
    }
    var audio = b.assets.filter(function (a) { return a.kind === 'audio'; });
    clear(box).appendChild(h('div', { class: 'detail' },
      h('div', { class: 'stack' }, cover(b, false), actions.length ? h('div', { class: 'row-actions' }, actions) : null),
      h('div', { class: 'stack' },
        h('dl', { class: 'kv' },
          h('dt', { text: 'Status' }), h('dd', null, statusPill(b.status)),
          h('dt', { text: 'Book id' }), h('dd', { text: b.id }),
          h('dt', { text: 'Length' }), h('dd', { text: fmtDuration(b.durationSec) + ' · ' + plural(b.chapterCount, 'chapter', 'chapters') }),
          h('dt', { text: 'Audio' }), h('dd', { text: plural(audio.length, 'file', 'files') + ', ' + fmtBytes(b.totalBytes) + ' in total' }),
          h('dt', { text: 'Cover' }), h('dd', { text: b.hasCover ? 'Uploaded image' : 'Typographic (no image)' }),
          h('dt', { text: 'Published' }), h('dd', { text: fmtDate(b.publishedAt) }),
          h('dt', { text: 'Announced' }), h('dd', { text: b.announcedAt ? fmtDate(b.announcedAt) : 'Not yet' }),
          h('dt', { text: 'Requests' }), h('dd', { text: plural(b.linkedRequests, 'linked request', 'linked requests') })),
        form)));
  }

  // ------------------------------------------------------------------ Requests

  var REQUEST_FILTERS = [['active', 'Active'], ['open', 'Open'], ['planned', 'Planned'], ['added', 'Added'], ['declined', 'Declined'], ['withdrawn', 'Withdrawn'], ['all', 'All']];

  function booksForPicker() {
    if (S.bookCache) return Promise.resolve(S.bookCache);
    return api('GET', '/books').then(function (d) { S.bookCache = d.items; return d.items; });
  }

  function renderRequests(main) {
    main.appendChild(sectionHead('Requests', 'Titles members asked for. Your reply is shown to the member in the app.'));
    var filter = 'active';
    var chipBox = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter requests' });
    var listBox = h('div');
    function drawChips() {
      clear(chipBox);
      REQUEST_FILTERS.forEach(function (f) {
        chipBox.appendChild(h('button', { class: 'chip', type: 'button', 'aria-pressed': String(filter === f[0]), text: f[1], onclick: function () { filter = f[0]; drawChips(); load(); } }));
      });
    }
    function load() {
      loadInto(listBox, function () { return api('GET', '/requests?status=' + encodeURIComponent(filter)); }, function (d) {
        if (!d.items.length) return h('div', { class: 'list' }, empty('No requests here', filter === 'active' ? 'When members ask for a title it appears here.' : 'Try another filter.'));
        return h('div', { class: 'list' }, d.items.map(function (r) {
          var triage = r.status === 'withdrawn' ? null : h('button', { class: 'btn btn-sm', type: 'button', text: 'Reply / update', onclick: function () { openRequest(r, load); } });
          return h('div', { class: 'item' },
            h('div', { class: 'item-main' },
              h('span', { class: 'item-title' }, h('span', { class: 'serif', text: r.title }), r.author ? h('span', { class: 'muted', text: ' by ' + r.author }) : null),
              h('span', { class: 'item-meta' }, statusPill(r.status), h('span', { text: r.requester.email }), h('span', { text: 'Asked ' + ago(r.createdAt) }), r.book ? h('span', { text: 'Linked: ' + (r.book.title || r.book.id) }) : null),
              r.note ? h('p', { class: 'quote', text: r.note }) : null,
              r.adminNote ? h('p', { class: 'reply', text: 'Your reply: ' + r.adminNote }) : null),
            h('div', { class: 'item-actions' }, triage));
        }));
      });
    }
    drawChips();
    main.appendChild(h('div', { class: 'toolbar' }, chipBox));
    main.appendChild(listBox);
    load();
  }

  function openRequest(r, onChange) {
    var status = h('select', { id: 'req-status' }, ['open', 'planned', 'added', 'declined'].map(function (s) { return h('option', { value: s, selected: r.status === s, text: s }); }));
    var note = h('textarea', { id: 'req-note', maxlength: '1000', placeholder: 'For example: Added today, enjoy! / Not available as an audiobook yet.' });
    note.value = r.adminNote || '';
    var bookSel = h('select', { id: 'req-book' }, h('option', { value: '', text: 'No linked book' }));
    booksForPicker().then(function (books) {
      books.slice().sort(function (a, b) { return a.title.localeCompare(b.title); }).forEach(function (b) {
        bookSel.appendChild(h('option', { value: b.id, selected: r.book && r.book.id === b.id, text: b.title + ' — ' + b.author + (b.status === 'published' ? '' : ' (' + b.status + ')') }));
      });
    }, function () {});
    var save = h('button', { class: 'btn btn-primary', type: 'button', text: 'Save' });
    save.addEventListener('click', function () {
      var patch = {};
      if (status.value !== r.status) patch.status = status.value;
      if (note.value.trim() !== (r.adminNote || '')) patch.adminNote = note.value;
      var linked = r.book ? r.book.id : '';
      if (bookSel.value !== linked) patch.bookId = bookSel.value || null;
      if (!Object.keys(patch).length) { toast(MESSAGES.nothing_to_change); return; }
      act(save, function () { return api('PATCH', '/requests/' + encodeURIComponent(r.id), patch); }, 'Request updated.', function () { closeDialog(); onChange(); refreshBadges(); });
    });
    openDialog('Request: ' + r.title, h('div', { class: 'stack' },
      h('p', { class: 'muted', text: 'From ' + r.requester.email + ', ' + fmtDate(r.createdAt) + (r.author ? '. Author: ' + r.author : '') }),
      r.note ? h('p', { class: 'quote', text: r.note }) : null,
      h('label', { class: 'field', for: 'req-status' }, h('span', { text: 'Status' }), status),
      h('label', { class: 'field', for: 'req-note' }, h('span', { text: 'Reply to the member (shown in the app)' }), note),
      h('label', { class: 'field', for: 'req-book' }, h('span', { text: 'Book that fulfils it' }), bookSel)),
      [h('button', { class: 'btn btn-ghost', type: 'button', text: 'Cancel', onclick: closeDialog }), save]);
  }

  // ------------------------------------------------------------------ Announcements

  function renderAnnouncements(main) {
    main.appendChild(sectionHead('Announcements', 'Email members a short digest of newly published books. Each book is announced once.'));
    var body = h('div');
    main.appendChild(body);
    function load() { loadInto(body, function () { return api('GET', '/announcements'); }, draw); }
    function draw(d) {
      var selected = {};
      var out = [];
      if (!d.email.available) out.push(h('p', { class: 'notice', text: 'Email is not configured for this deployment, so announcements cannot be sent.' }));
      var counter = h('p', { class: 'muted' });
      var preview = h('div', { class: 'stack', hidden: true });
      var previewBtn = h('button', { class: 'btn', type: 'button', text: 'Preview email', disabled: true });
      var sendBtn = h('button', { class: 'btn btn-primary', type: 'button', text: 'Send', disabled: true });
      var boxes = [];
      function ids() { return Object.keys(selected).filter(function (k) { return selected[k]; }); }
      function update() {
        var n = ids().length;
        counter.textContent = plural(n, 'book', 'books') + ' selected (up to ' + d.maxBooksPerAnnouncement + ') · ' + plural(d.recipients, 'member', 'members') + ' will get one email · ' + d.email.remainingToday + ' of ' + d.email.dailyCap + ' console emails left today (UTC)';
        boxes.forEach(function (b) { b.disabled = !b.checked && n >= d.maxBooksPerAnnouncement; });
        previewBtn.disabled = n === 0;
        sendBtn.disabled = n === 0 || !d.email.available || d.recipients === 0;
        sendBtn.textContent = 'Send to ' + plural(d.recipients, 'member', 'members');
        preview.hidden = true;
      }
      var picks = d.unannounced.map(function (b) {
        var box = h('input', { type: 'checkbox', 'aria-label': 'Include ' + b.title });
        boxes.push(box);
        box.addEventListener('change', function () { selected[b.id] = box.checked; update(); });
        return h('label', { class: 'pick' }, box, cover(b, true), h('span', { class: 'item-main' }, h('span', { class: 'book-title', text: b.title }), h('span', { class: 'book-author', text: b.author + ' · published ' + fmtDay(b.publishedAt) })));
      });
      previewBtn.addEventListener('click', function () {
        act(previewBtn, function () { return api('GET', '/announcements/preview?bookIds=' + encodeURIComponent(ids().join(','))); }, null, function (p) {
          clear(preview);
          append(preview, [h('h3', { text: 'Subject: ' + p.subject }), h('div', { class: 'preview', text: p.text }), h('p', { class: 'hint', text: 'Shown here for your own address; each member gets the same text, plain, with no tracking.' })]);
          preview.hidden = false;
        });
      });
      var progress = h('div', { class: 'stack', hidden: true });
      sendBtn.addEventListener('click', function () {
        var chosen = ids();
        var view = S.view;
        var days = d.expectedDays > 1 ? ' At today\u2019s budget this takes about ' + plural(d.expectedDays, 'day', 'days') + '; the rest is sent on later days when you press Send remaining.' : '';
        if (sendBtn.disabled) return;
        sendBtn.disabled = true;
        confirmAction('Send the announcement?', plural(d.recipients, 'member', 'members') + ' with new-title emails switched on will each get one email listing ' + plural(chosen.length, 'book', 'books') + '. This cannot be undone.' + days, 'Send emails', false).then(function (ok) {
          if (!ok) { sendBtn.disabled = false; return; }
          api('POST', '/announcements', { bookIds: chosen }).then(function (r) {
            // The announcement exists either way; sending starts only if the admin is still here.
            // If they left, it is listed under History with "Send remaining".
            runSlices(r.announcement.id, progress, function () { load(); refreshBadges(); }, false, view);
          }, function (err) { toast(messageFor(err), true); sendBtn.disabled = false; });
        });
      });
      out.push(h('section', { class: 'card' },
        h('div', { class: 'card-title' }, h('h2', { text: 'Published, not yet announced' })),
        picks.length ? h('div', { class: 'list' }, picks) : empty('Nothing to announce', 'Every published book has been announced.'),
        picks.length ? h('div', { class: 'stack spaced' }, counter, h('div', { class: 'row-actions' }, previewBtn, sendBtn), preview) : null,
        progress));
      out.push(h('h2', { class: 'spaced', text: 'History' }));
      out.push(d.history.length ? h('div', { class: 'list' }, d.history.map(function (a) { return historyItem(a, load); })) : h('div', { class: 'list' }, empty('No announcements yet', null)));
      if (picks.length) update();
      return out;
    }
    load();
  }

  var STOP_TEXT = {
    complete: 'All done.',
    daily_email_cap: 'Today\u2019s email budget is used up. Press Send remaining on a later day (UTC) to continue.',
    provider_rate_limited: 'The email provider asked us to slow down. Wait a minute, then press Send remaining.',
    provider_quota: 'The email provider\u2019s quota is used up. Try again tomorrow.',
    email_unavailable: 'Email is not configured.',
    busy: 'Another send was running at the same time. Press Send remaining to continue.',
    nothing_due: 'Nothing is waiting to be sent.'
  };

  function sendSummary(r) {
    var c = r.announcement.counts;
    var line = plural(c.sent, 'email', 'emails') + ' accepted of ' + r.announcement.recipientCount + ', ' + c.failed + ' failed, ' + c.skipped + ' skipped';
    if (c.unknown) line += ', ' + c.unknown + ' with an unknown outcome';
    return line + '. ' + (STOP_TEXT[r.stoppedBecause] || ('Stopped: ' + String(r.stoppedBecause).replace(/_/g, ' ') + '.'));
  }

  function stopAllRuns() {
    Object.keys(RUNS).forEach(function (id) { stopRun(RUNS[id]); });
  }

  function stopRun(run) {
    run.cancelled = true;
    if (run.timer) clearTimeout(run.timer);
    run.timer = null;
    if (RUNS[run.id] === run) delete RUNS[run.id];
  }

  /**
   * Sends an announcement slice by slice (each server call is bounded), showing progress, until
   * it completes or stops for a reason the admin must see. One run per announcement at a time;
   * it lives in module state and is stopped by Stop, sign-out, session reset and navigation.
   * 'busy' (another invocation holds the remaining recipients) backs off with the server's hint;
   * after MAX_NO_PROGRESS rounds without progress it stops with a clear message.
   */
  function runSlices(id, box, done, retryFailed, view) {
    // "view" is the view generation captured when the admin pressed the button. A run never starts
    // from a callback that outlived that view (a delayed creation or resend response).
    if (view !== S.view) return null;
    if (RUNS[id]) {
      toast('This announcement is already being sent.');
      return null;
    }
    var run = { id: id, cancelled: false, timer: null, noProgress: 0, last: -1 };
    RUNS[id] = run;
    var bar = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-label': 'Sending progress' }, h('span'));
    var line = h('p', { role: 'status', text: 'Sending\u2026' });
    var stopBtn = h('button', { class: 'btn btn-sm', type: 'button', text: 'Stop after this batch', onclick: function () { run.stopRequested = true; stopBtn.disabled = true; } });
    clear(box);
    append(box, [bar, line, h('div', { class: 'row-actions' }, stopBtn)]);
    box.hidden = false;
    var first = true;
    function finish(text, isError, r) {
      stopRun(run);
      line.textContent = text;
      if (isError) line.setAttribute('role', 'alert');
      stopBtn.hidden = true;
      toast(text, isError);
      // Only a completed run reloads the section; a stop or an error keeps its message in place.
      if (done && r && !isError && !r.stopped) done(r);
    }
    function step() {
      run.timer = null;
      if (run.cancelled) return;
      if (run.stopRequested) { finish('Stopped. Press Send remaining to continue.', false, { stopped: true }); return; }
      var payload = first && retryFailed ? { retryFailed: true } : {};
      first = false;
      api('POST', '/announcements/' + encodeURIComponent(id) + '/send', payload).then(function (r) {
        if (run.cancelled) return;
        var a = r.announcement;
        var c = a.counts;
        var handled = c.sent + c.failed + c.skipped + c.unknown;
        bar.setAttribute('aria-valuemax', String(a.recipientCount));
        bar.setAttribute('aria-valuenow', String(handled));
        bar.firstChild.style.setProperty('width', (a.recipientCount ? Math.round((handled / a.recipientCount) * 100) : 100) + '%');
        var progressed = handled > run.last;
        run.last = handled;
        run.noProgress = progressed ? 0 : run.noProgress + 1;
        if ((r.stoppedBecause === 'batch_limit' || r.stoppedBecause === 'busy') && run.noProgress >= MAX_NO_PROGRESS) {
          finish('Sending paused: no progress after ' + MAX_NO_PROGRESS + ' tries (another send may be holding these recipients). Try Send remaining in a few minutes.', true, r);
          return;
        }
        if (r.stoppedBecause === 'busy') {
          var wait = Math.min(60, (r.retryAfterSec || 5) * Math.pow(2, Math.max(0, run.noProgress - 1)));
          line.textContent = 'Another send is working on these recipients. Checking again in ' + wait + ' s\u2026';
          run.timer = setTimeout(step, wait * 1000);
          return;
        }
        if (r.stoppedBecause === 'batch_limit') {
          line.textContent = 'Sending\u2026 ' + handled + ' of ' + a.recipientCount + ' handled.';
          step();
          return;
        }
        finish(sendSummary(r), r.stoppedBecause !== 'complete', r);
      }, function (err) {
        if (run.cancelled) return;
        stopRun(run);
        line.textContent = 'Sending stopped: ' + messageFor(err);
        line.setAttribute('role', 'alert');
        stopBtn.hidden = true;
        box.appendChild(h('div', { class: 'row-actions' }, h('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Retry', onclick: function () { runSlices(id, box, done, false, S.view); } })));
      });
    }
    step();
    return run;
  }

  function historyItem(a, reload) {
    var c = a.counts;
    var done = c.sent + c.failed + c.skipped + c.unknown;
    var progress = h('div', { class: 'stack', hidden: true });
    var bar = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(a.recipientCount), 'aria-valuenow': String(done), 'aria-label': 'Sending progress' }, h('span'));
    bar.firstChild.style.setProperty('width', (a.recipientCount ? Math.round((done / a.recipientCount) * 100) : 100) + '%');
    var actions = [];
    if (!a.completedAt) {
      var resume = h('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Send remaining' });
      resume.addEventListener('click', function () { resume.disabled = true; if (!runSlices(a.id, progress, reload, false, S.view)) resume.disabled = false; });
      actions.push(resume);
    }
    if (c.failed > 0) {
      var retry = h('button', { class: 'btn btn-sm', type: 'button', text: 'Retry failed' });
      retry.addEventListener('click', function () {
        var view = S.view;
        confirmAction('Retry failed emails?', plural(c.failed, 'member', 'members') + ' did not get this announcement. Try sending to them again?', 'Retry', false).then(function (ok) {
          if (ok) { retry.disabled = true; runSlices(a.id, progress, reload, true, view); }
        });
      });
      actions.push(retry);
    }
    if (c.unknown > 0) {
      var markDone = h('button', { class: 'btn btn-sm', type: 'button', text: 'Mark as delivered' });
      markDone.addEventListener('click', function () {
        confirmAction('Mark as delivered?', 'For ' + plural(c.unknown, 'member', 'members') + ' we cannot tell whether the email arrived. Marking them as delivered sends nothing more.', 'Mark as delivered', false).then(function (ok) {
          if (ok) act(markDone, function () { return api('POST', '/announcements/' + encodeURIComponent(a.id) + '/unknown', { action: 'mark_done' }); }, 'Marked as delivered.', reload);
        });
      });
      var resend = h('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Resend (may duplicate)' });
      resend.addEventListener('click', function () {
        var view = S.view;
        confirmAction('Resend to ' + plural(c.unknown, 'member', 'members') + '?', 'The email provider may already have delivered these. Resending can give those members the same email twice.', 'Resend anyway', true).then(function (ok) {
          if (ok) act(resend, function () { return api('POST', '/announcements/' + encodeURIComponent(a.id) + '/unknown', { action: 'resend' }); }, null, function () { runSlices(a.id, progress, reload, false, view); });
        });
      });
      actions.push(markDone, resend);
    }
    return h('div', { class: 'item' },
      h('div', { class: 'item-main' },
        h('span', { class: 'item-title', text: a.books.map(function (b) { return b.title; }).join(', ') }),
        h('span', { class: 'item-meta' },
          a.completedAt ? pill('complete', 'success') : pill('in progress', 'accent'),
          h('span', { text: fmtDate(a.createdAt) }),
          h('span', { text: 'by ' + (a.createdBy.email || a.createdBy.id) }),
          h('span', { text: c.sent + ' sent · ' + c.failed + ' failed · ' + c.skipped + ' skipped' + (c.unknown ? ' · ' + c.unknown + ' outcome unknown' : '') + (c.pending + c.sending ? ' · ' + (c.pending + c.sending) + ' waiting' + (a.expectedDays > 1 ? ' (about ' + plural(a.expectedDays, 'day', 'days') + ')' : '') : '') })),
        bar, progress),
      h('div', { class: 'item-actions' }, actions));
  }

  // ------------------------------------------------------------------ Activity

  function renderActivity(main) {
    main.appendChild(sectionHead('Activity', 'Every change, newest first. No codes, tokens or passwords are ever recorded.'));
    var list = h('div', { class: 'list' });
    var more = h('button', { class: 'btn', type: 'button', text: 'Load more', hidden: true });
    var status = h('div');
    var cursor = null;
    function page() {
      more.disabled = true;
      if (!cursor) status.appendChild(spinnerRow());
      api('GET', '/audit?limit=50' + (cursor ? '&before=' + encodeURIComponent(cursor) : '')).then(function (d) {
        clear(status);
        d.items.forEach(function (a) { list.appendChild(activityItem(a)); });
        if (!list.firstChild) list.appendChild(empty('No activity yet', null));
        cursor = d.nextBefore;
        more.hidden = !cursor;
        more.disabled = false;
      }, function (err) {
        clear(status).appendChild(h('div', { class: 'error-box card', role: 'alert' }, h('p', { text: messageFor(err) })));
        more.disabled = false;
      });
    }
    more.addEventListener('click', page);
    main.appendChild(status);
    main.appendChild(list);
    main.appendChild(h('div', { class: 'row-actions spaced' }, more));
    page();
  }

  // ------------------------------------------------------------------ boot

  function boot() {
    wireSignIn();
    window.addEventListener('hashchange', navigate);
    api('GET', '/session').then(function (s) {
      S.identity = s.accessIdentity;
      S.accessMode = s.accessMode;
      if (s.signedIn) enterShell(s); else showSignIn('');
    }, function (err) {
      byId('boot-text').textContent = messageFor(err);
      byId('boot').querySelector('.spinner').hidden = true;
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
`;
