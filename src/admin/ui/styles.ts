/**
 * Console stylesheet (served as /assets/console.css). Design language: dark, calm, one warm
 * ember-orange accent, serif for book titles, system sans for everything else. Tokens are the
 * shared design tokens; test/admin-console-ui.test.ts checks WCAG AA contrast for every
 * foreground/background pair used for text here.
 */
export const CONSOLE_CSS = String.raw`:root {
  --background: #0E0F13;
  --card: #191B21;
  --secondary: #23262E;
  --border: #30343E;
  --foreground: #F4F1EA;
  --muted: #A7ACB8;
  --primary: #FF9A1F;
  --primary-foreground: #1B1204;
  --accent: #FFC56B;
  --notice: #2A2110;
  --notice-border: #5C4517;
  --notice-text: #F3D08A;
  --danger: #FF6B5E;
  --danger-bg: #2E1716;
  --success: #5CC98B;
  --success-bg: #16291F;
  --primary-bg: #2B1C08;
  --radius: 12px;
  --radius-sm: 8px;
  --serif: "Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, "Times New Roman", serif;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--background);
  color: var(--foreground);
  font-family: var(--sans);
  font-size: 16px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}
[hidden] { display: none !important; }
a { color: var(--primary); }
h1, h2, h3 { line-height: 1.25; margin: 0; font-weight: 650; }
h1 { font-size: 1.6rem; }
h2 { font-size: 1.15rem; }
h3 { font-size: 1rem; }
p { margin: 0; }
.muted { color: var(--muted); }
.hint { color: var(--muted); font-size: 0.875rem; }
.serif { font-family: var(--serif); }
.skip { position: absolute; left: -9999px; top: 8px; background: var(--primary); color: var(--primary-foreground); padding: 8px 12px; border-radius: var(--radius-sm); z-index: 100; }
.skip:focus { left: 8px; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
[tabindex="-1"]:focus { outline: none; }
.noscript { padding: 24px; }
.spaced { margin-top: 28px; margin-bottom: 12px; }

/* Buttons and fields */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  min-height: 44px; padding: 0 18px; border-radius: 999px; border: 1px solid var(--border);
  background: var(--secondary); color: var(--foreground); font: inherit; font-weight: 600; cursor: pointer;
  text-decoration: none; white-space: nowrap;
}
.btn:hover { border-color: var(--muted); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary { background: var(--primary); border-color: var(--primary); color: var(--primary-foreground); }
.btn-primary:hover { background: var(--accent); border-color: var(--accent); }
.btn-danger { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }
.btn-ghost { background: transparent; }
.btn-sm { min-height: 36px; padding: 0 14px; font-size: 0.875rem; }
.field { display: flex; flex-direction: column; gap: 6px; font-weight: 600; font-size: 0.9rem; }
.field > span { color: var(--foreground); }
input[type=text], input[type=email], input[type=search], select, textarea {
  width: 100%; min-height: 44px; padding: 10px 12px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--secondary); color: var(--foreground); font: inherit; font-weight: 400;
}
textarea { min-height: 96px; resize: vertical; }
input:focus, select:focus, textarea:focus { border-color: var(--primary); outline: none; box-shadow: 0 0 0 3px rgba(255, 154, 31, 0.25); }
input[readonly] { color: var(--muted); }
.check { display: flex; align-items: center; gap: 10px; min-height: 44px; font-weight: 500; }
.check input { width: 20px; height: 20px; accent-color: var(--primary); }
.stack { display: flex; flex-direction: column; gap: 14px; }
.row-actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.message { padding: 10px 12px; border-radius: var(--radius-sm); background: var(--danger-bg); color: var(--danger); border: 1px solid var(--danger); }
.message.ok { background: var(--success-bg); color: var(--success); border-color: var(--success); }

/* Boot and sign-in */
.boot { min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; color: var(--muted); }
.spinner { width: 28px; height: 28px; border-radius: 50%; border: 3px solid var(--border); border-top-color: var(--primary); animation: spin 0.9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
.signin { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
.signin-card { width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--border); border-radius: 18px; padding: 28px; display: flex; flex-direction: column; gap: 16px; }
.brand { display: flex; align-items: center; gap: 8px; font-weight: 700; letter-spacing: 0.01em; }
.brand-lg { font-size: 1.1rem; }
.brand-mark { width: 26px; height: 26px; color: var(--primary); flex: none; }
.brand-tag { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--primary-foreground); background: var(--primary); border-radius: 999px; padding: 2px 8px; }

/* Shell */
.shell { min-height: 100vh; display: grid; grid-template-columns: 232px 1fr; grid-template-rows: auto 1fr; grid-template-areas: "top top" "nav main"; }
.topbar { grid-area: top; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 24px; border-bottom: 1px solid var(--border); background: var(--card); position: sticky; top: 0; z-index: 10; }
.who { display: flex; align-items: center; gap: 12px; min-width: 0; }
.who-email { color: var(--muted); font-size: 0.875rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav { grid-area: nav; display: flex; flex-direction: column; gap: 4px; padding: 20px 12px; border-right: 1px solid var(--border); }
.nav-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 44px; padding: 0 14px; border-radius: 10px; border: 0; background: transparent; color: var(--muted); font: inherit; font-weight: 600; text-align: left; cursor: pointer; }
.nav-item:hover { color: var(--foreground); background: var(--secondary); }
.nav-item[aria-current=page] { color: var(--foreground); background: var(--secondary); box-shadow: inset 3px 0 0 var(--primary); }
.badge { min-width: 22px; height: 22px; padding: 0 7px; border-radius: 999px; background: var(--primary); color: var(--primary-foreground); font-size: 0.75rem; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
.main { grid-area: main; padding: 28px 32px 64px; max-width: 1180px; width: 100%; outline: none; }
.section-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
.section-head p { margin-top: 4px; }
.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 20px; }
.card + .card, .card + .list, .list + .card { margin-top: 16px; }
.card-title { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.grid-stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; margin-bottom: 16px; }
.stat { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; display: flex; flex-direction: column; gap: 6px; }
.stat-value { font-size: 1.9rem; font-weight: 700; line-height: 1.1; }
.stat-label { color: var(--muted); font-size: 0.875rem; }
.stat.attention { border-color: var(--notice-border); background: var(--notice); }
.stat.attention .stat-label { color: var(--notice-text); }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.notice { background: var(--notice); border: 1px solid var(--notice-border); color: var(--notice-text); border-radius: var(--radius-sm); padding: 12px 14px; margin-bottom: 16px; }

/* Lists (responsive rows instead of tables) */
.toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
.toolbar input[type=search] { flex: 1 1 240px; max-width: 360px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; }
.chip { min-height: 36px; padding: 0 14px; border-radius: 999px; border: 1px solid var(--border); background: var(--card); color: var(--muted); font: inherit; font-size: 0.875rem; font-weight: 600; cursor: pointer; }
.chip[aria-pressed=true] { background: var(--primary); color: var(--primary-foreground); border-color: var(--primary); }
.list { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; align-items: center; padding: 14px 18px; border-top: 1px solid var(--border); }
.item:first-child { border-top: 0; }
.item-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.item-title { font-weight: 600; overflow-wrap: anywhere; }
.item-meta { color: var(--muted); font-size: 0.875rem; display: flex; flex-wrap: wrap; gap: 4px 12px; }
.item-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.empty { padding: 36px 20px; text-align: center; color: var(--muted); display: flex; flex-direction: column; align-items: center; gap: 12px; }
.empty-title { color: var(--foreground); font-weight: 600; }
.loading { padding: 28px; display: flex; align-items: center; gap: 12px; color: var(--muted); }
.error-box { padding: 18px; display: flex; flex-direction: column; gap: 12px; align-items: flex-start; color: var(--danger); }
.pill { display: inline-flex; align-items: center; height: 24px; padding: 0 10px; border-radius: 999px; font-size: 0.75rem; font-weight: 700; letter-spacing: 0.02em; background: var(--secondary); color: var(--muted); white-space: nowrap; }
.pill-success { background: var(--success-bg); color: var(--success); }
.pill-danger { background: var(--danger-bg); color: var(--danger); }
.pill-accent { background: var(--notice); color: var(--accent); }
.pill-primary { background: var(--primary-bg); color: var(--primary); }
.you { color: var(--accent); font-weight: 700; font-size: 0.8rem; }
.quote { border-left: 3px solid var(--border); padding-left: 10px; color: var(--foreground); white-space: pre-wrap; overflow-wrap: anywhere; }
.reply { border-left: 3px solid var(--primary); padding-left: 10px; color: var(--foreground); white-space: pre-wrap; overflow-wrap: anywhere; }

/* Books */
.book-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 18px; }
.book { display: flex; flex-direction: column; gap: 8px; background: transparent; border: 0; padding: 0; color: inherit; font: inherit; text-align: left; cursor: pointer; border-radius: var(--radius-sm); }
.book:hover .cover { border-color: var(--muted); }
.cover { position: relative; width: 100%; aspect-ratio: 1 / 1; border-radius: 7px; overflow: hidden; background: var(--secondary); border: 1px solid var(--border); display: flex; align-items: flex-end; }
.cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover-type { padding: 12px; display: flex; flex-direction: column; gap: 6px; width: 100%; height: 100%; justify-content: space-between; }
.cover-type-title { font-family: var(--serif); font-size: 1.05rem; line-height: 1.2; color: var(--foreground); overflow-wrap: anywhere; }
.cover-type-author { font-size: 0.75rem; color: var(--foreground); opacity: 0.85; }
.cover-sm { width: 56px; flex: none; }
.cover-sm .cover-type { padding: 6px; }
.cover-sm .cover-type-title { font-size: 0.6rem; }
.cover-sm .cover-type-author { display: none; }
.book-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.dialog .notice { margin-bottom: 0; }
.book-title { font-family: var(--serif); font-size: 1.02rem; line-height: 1.25; overflow-wrap: anywhere; }
.book-author { color: var(--muted); font-size: 0.875rem; }
.book-row { display: flex; gap: 12px; align-items: center; min-width: 0; }
.detail { display: grid; grid-template-columns: 200px 1fr; gap: 20px; }
.kv { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; font-size: 0.9rem; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; overflow-wrap: anywhere; }

/* Announcements */
.pick { display: flex; align-items: center; gap: 12px; padding: 10px 18px; border-top: 1px solid var(--border); min-height: 64px; cursor: pointer; }
.pick:first-child { border-top: 0; }
.pick input { width: 20px; height: 20px; accent-color: var(--primary); flex: none; }
.preview { white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85rem; background: var(--background); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 14px; overflow-wrap: anywhere; }
.progress { height: 8px; border-radius: 999px; background: var(--secondary); overflow: hidden; }
.progress > span { display: block; height: 100%; background: var(--primary); width: 0; }

/* Dialog and toasts */
.dialog { width: min(640px, calc(100vw - 32px)); max-height: calc(100vh - 48px); border: 1px solid var(--border); border-radius: 16px; background: var(--card); color: var(--foreground); padding: 0; }
.dialog::backdrop { background: rgba(5, 6, 8, 0.72); }
.dialog-body { padding: 22px; display: flex; flex-direction: column; gap: 16px; }
.dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 10px; }
.code-box { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.95rem; background: var(--background); border: 1px solid var(--primary); border-radius: var(--radius-sm); padding: 12px; overflow-wrap: anywhere; user-select: all; }
.toasts { position: fixed; right: 16px; bottom: 16px; display: flex; flex-direction: column; gap: 8px; z-index: 50; max-width: min(420px, calc(100vw - 32px)); }
.toast { background: var(--secondary); border: 1px solid var(--border); border-left: 4px solid var(--success); color: var(--foreground); padding: 12px 14px; border-radius: var(--radius-sm); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4); }
.toast.error { border-left-color: var(--danger); }

/* Phone and small tablets */
@media (max-width: 860px) {
  .shell { grid-template-columns: 1fr; grid-template-rows: auto auto 1fr; grid-template-areas: "top" "nav" "main"; }
  .topbar { padding: 10px 16px; }
  .who-email { display: none; }
  .nav { flex-direction: row; overflow-x: auto; padding: 8px 12px; border-right: 0; border-bottom: 1px solid var(--border); position: sticky; top: 57px; background: var(--background); z-index: 9; scrollbar-width: none; }
  .nav::-webkit-scrollbar { display: none; }
  .nav-item { flex: none; padding: 0 12px; }
  .nav-item[aria-current=page] { box-shadow: inset 0 -3px 0 var(--primary); }
  .main { padding: 20px 16px 48px; }
  .two-col, .detail { grid-template-columns: 1fr; }
  .detail .cover { max-width: 200px; }
  .item { grid-template-columns: 1fr; }
  .item-actions { justify-content: flex-start; }
  .book-grid { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 14px; }
  .grid-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  h1 { font-size: 1.35rem; }
  .toasts { left: 16px; right: 16px; }
}
`;
