/**
 * Static checks on the console assets. The regex checks are TRIPWIRES, not proofs: they catch
 * the obvious regressions (an inline script, an innerHTML assignment, an external URL) but a
 * determined rewrite could evade them. The real behaviour (CSP violations, text rendering,
 * sign-out failure handling, dialog wiping) is exercised in a browser by
 * scripts/admin-console-browser.ts. The contrast check is exact.
 */
import { describe, expect, it } from 'vitest';
import { CONSOLE_CSS, CONSOLE_HTML, CONSOLE_ICON, CONSOLE_JS } from '../src/admin/ui/assets.ts';

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

function tokens(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of CONSOLE_CSS.matchAll(/--([a-z-]+):\s*(#[0-9A-Fa-f]{6});/g)) out[m[1]!] = m[2]!;
  return out;
}

describe('console assets (tripwires plus an exact contrast check)', () => {
  it('tripwire: the page has no inline script, no inline style, no style attributes and no external resources', () => {
    expect(CONSOLE_HTML).toMatch(/<script src="\/assets\/console\.js" defer><\/script>/);
    expect([...CONSOLE_HTML.matchAll(/<script\b[^>]*>/g)].every((m) => /src="\/assets\//.test(m[0]))).toBe(true);
    expect(CONSOLE_HTML).not.toMatch(/<style|style=|\son[a-z]+=|javascript:/i);
    expect(CONSOLE_HTML).not.toMatch(/(src|href)="(https?:)?\/\//i);
    expect(CONSOLE_ICON).not.toMatch(/<script|on[a-z]+=|href=/i);
  });

  it('tripwire: the script never uses HTML sinks, eval or inline styles, and talks only to the same origin', () => {
    for (const forbidden of [/\.innerHTML/, /\.outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\(/, /new Function/, /setAttribute\(\s*['"]style/, /\.cssText/, /setTimeout\(\s*['"]/, /localStorage|sessionStorage|indexedDB/, /https?:\/\//]) {
      expect(CONSOLE_JS, String(forbidden)).not.toMatch(forbidden);
    }
    expect(CONSOLE_JS).toContain("var BASE = '/v1/admin';");
    expect(CONSOLE_JS).toContain("credentials: 'same-origin'");
    expect(CONSOLE_JS).toContain("'x-phoenix-csrf'");
    // The DOM helper only ever sets text through textContent.
    expect(CONSOLE_JS).toContain("else if (k === 'text') el.textContent = String(v);");
  });

  it('tripwire: the stylesheet loads nothing from elsewhere', () => {
    expect(CONSOLE_CSS).not.toMatch(/@import|url\(/);
  });

  it('meets WCAG AA contrast (4.5:1) for every text colour on the surfaces it is used on', () => {
    const t = tokens();
    const pairs: [string, string][] = [
      ['foreground', 'background'], ['foreground', 'card'], ['foreground', 'secondary'],
      ['muted', 'background'], ['muted', 'card'], ['muted', 'secondary'],
      ['primary-foreground', 'primary'], ['primary-foreground', 'accent'],
      ['primary', 'background'], ['primary', 'card'], ['primary', 'primary-bg'],
      ['accent', 'notice'], ['accent', 'card'],
      ['notice-text', 'notice'],
      ['danger', 'danger-bg'], ['danger', 'card'],
      ['success', 'success-bg'], ['success', 'card'],
    ];
    for (const [fg, bg] of pairs) {
      expect(t[fg], fg).toMatch(/^#/);
      expect(t[bg], bg).toMatch(/^#/);
      expect(contrast(t[fg]!, t[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    // Typographic cover colours under off-white titles.
    for (const m of CONSOLE_JS.match(/COVER_COLOURS = \[([^\]]+)\]/)![1]!.matchAll(/#[0-9A-F]{6}/g)) {
      expect(contrast(t.foreground!, m[0]), m[0]).toBeGreaterThanOrEqual(4.5);
    }
    // Shared design tokens are kept as specified.
    expect(t).toMatchObject({ background: '#0E0F13', card: '#191B21', secondary: '#23262E', foreground: '#F4F1EA', muted: '#A7ACB8', primary: '#FF9A1F', 'primary-foreground': '#1B1204', accent: '#FFC56B' });
  });
});
