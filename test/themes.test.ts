import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '../web');

interface ThemeEntry {
    readonly id: string;
    readonly name: string;
    readonly css: string | null;
    readonly minContrast: number;
    readonly themeColor: { readonly light: string; readonly dark: string };
}

interface FontEntry {
    readonly id: string;
    readonly name: string;
    readonly css: string | null;
}

interface Registry {
    readonly version: number;
    readonly defaultTheme: string;
    readonly defaultFont: string;
    readonly themes: readonly ThemeEntry[];
    readonly fonts: readonly FontEntry[];
}

function parseLightDarkTokens(cssText: string): { light: Map<string, string>; dark: Map<string, string> } {
    const light = new Map<string, string>();
    const dark = new Map<string, string>();

    const ldRe = /(--[a-z0-9-]+)\s*:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = ldRe.exec(cssText)) !== null) {
        light.set(m[1]!, m[2]!.toLowerCase());
        dark.set(m[1]!, m[3]!.toLowerCase());
    }

    const plainRe = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
    while ((m = plainRe.exec(cssText)) !== null) {
        if (!light.has(m[1]!)) light.set(m[1]!, m[2]!.toLowerCase());
        if (!dark.has(m[1]!)) dark.set(m[1]!, m[2]!.toLowerCase());
    }
    return { light, dark };
}

function luminance(hex: string): number {
    const raw = hex.replace('#', '');
    const rgb = [0, 2, 4].map((i) => parseInt(raw.slice(i, i + 2), 16) / 255);
    const lin = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
}

function contrastRatio(fg: string, bg: string): number {
    const l1 = luminance(fg);
    const l2 = luminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const CONTRAST_PAIRS: ReadonlyArray<{ readonly label: string; readonly fg: string; readonly bg: string }> = [
    { label: 'header text on header bg', fg: '--header-fg', bg: '--header-bg' },
    { label: 'primary text on list bg', fg: '--text-primary', bg: '--list-bg' },
    { label: 'secondary text on list bg', fg: '--text-secondary', bg: '--list-bg' },
    { label: 'muted text on list bg', fg: '--text-muted', bg: '--list-bg' },
    { label: 'primary text on inbound bubble', fg: '--text-primary', bg: '--bubble-in' },
    { label: 'footer time on inbound bubble', fg: '--footer-in', bg: '--bubble-in' },
    { label: 'link on inbound bubble', fg: '--link-in', bg: '--bubble-in' },
    { label: 'sender name on inbound bubble', fg: '--sender-fg', bg: '--bubble-in' },
    { label: 'primary text on outbound bubble', fg: '--text-primary', bg: '--bubble-out' },
    { label: 'footer time on outbound bubble', fg: '--footer-out', bg: '--bubble-out' },
    { label: 'link on outbound bubble', fg: '--link-out', bg: '--bubble-out' },
    { label: 'button text on accent btn', fg: '--accent-btn-fg', bg: '--accent-btn-bg' },
    { label: 'accent text on surface bg', fg: '--link-in', bg: '--surface-bg' },
    { label: 'accent text on list bg', fg: '--link-in', bg: '--list-bg' },
    { label: 'accent text on subtle surface', fg: '--link-in', bg: '--surface-subtle' },
    { label: 'accent text on canvas bg', fg: '--link-in', bg: '--canvas-bg' },
    { label: 'error text on surface', fg: '--error-fg', bg: '--surface-bg' },
    { label: 'error text on subtle surface', fg: '--error-fg', bg: '--surface-subtle' },
    { label: 'primary text on composer pill', fg: '--text-primary', bg: '--composer-pill-bg' },
    { label: 'tab label on tab bar', fg: '--tab-fg', bg: '--tab-bg' },
    { label: 'active tab on tab bar', fg: '--tab-active-fg', bg: '--tab-bg' },
];

describe('Declarative Theme & Font Registry + WCAG Contrast Gate', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(webDir, 'themes/registry.json'), 'utf8')) as Registry;
    const baseTokens = parseLightDarkTokens(fs.readFileSync(path.join(webDir, 'tokens.css'), 'utf8'));

    it('declares valid unique themes and fonts with all referenced assets on disk', () => {
        const themeIds = new Set<string>();
        for (const t of registry.themes) {
            assert.match(t.id, /^[a-z0-9-]+$/);
            assert.equal(themeIds.has(t.id), false, `Duplicate theme id: ${t.id}`);
            themeIds.add(t.id);
            if (t.css !== null) {
                const full = path.join(webDir, t.css.replace(/^\//, ''));
                assert.ok(fs.existsSync(full), `Missing theme stylesheet: ${t.css}`);
            }
        }
        assert.ok(themeIds.has(registry.defaultTheme));

        const fontIds = new Set<string>();
        for (const f of registry.fonts) {
            assert.match(f.id, /^[a-z0-9-]+$/);
            assert.equal(fontIds.has(f.id), false, `Duplicate font id: ${f.id}`);
            fontIds.add(f.id);
            if (f.css !== null) {
                const full = path.join(webDir, f.css.replace(/^\//, ''));
                assert.ok(fs.existsSync(full), `Missing font stylesheet: ${f.css}`);
                const css = fs.readFileSync(full, 'utf8');
                assert.ok(
                    css.includes(`:root[data-font="${f.id}"]`),
                    `Font stylesheet ${f.css} must declare :root[data-font="${f.id}"] tokens (Single-SoR)`,
                );
                for (const m of css.matchAll(/url\("([^"]+\.woff2)"\)/g)) {
                    assert.match(m[1]!, /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.woff2$/, `Invalid font asset filename: ${m[1]}`);
                    const fontFile = path.join(path.dirname(full), m[1]!);
                    assert.ok(fs.existsSync(fontFile), `Missing woff2 referenced by ${f.css}: ${m[1]}`);
                }
            }
        }
        assert.ok(fontIds.has(registry.defaultFont));
    });

    for (const theme of registry.themes) {
        it(`passes WCAG contrast (>= ${theme.minContrast}:1) in Light and Dark for theme "${theme.id}"`, () => {
            const override = theme.css
                ? parseLightDarkTokens(fs.readFileSync(path.join(webDir, theme.css.replace(/^\//, '')), 'utf8'))
                : { light: new Map<string, string>(), dark: new Map<string, string>() };

            const resolvedLight = new Map([...baseTokens.light, ...override.light]);
            const resolvedDark = new Map([...baseTokens.dark, ...override.dark]);

            for (const [mode, map] of [
                ['light', resolvedLight],
                ['dark', resolvedDark],
            ] as const) {
                for (const pair of CONTRAST_PAIRS) {
                    const fg = map.get(pair.fg);
                    const bg = map.get(pair.bg);
                    assert.ok(fg, `${theme.id}/${mode} missing token ${pair.fg}`);
                    assert.ok(bg, `${theme.id}/${mode} missing token ${pair.bg}`);
                    const ratio = contrastRatio(fg, bg);
                    assert.ok(
                        ratio >= theme.minContrast,
                        `${theme.id}/${mode} "${pair.label}" (${pair.fg}=${fg} on ${pair.bg}=${bg}) contrast ${ratio.toFixed(2)}:1 < ${theme.minContrast}:1`,
                    );
                }
            }
        });
    }

    it('compensates font weight optically in dark mode while keeping static fonts safe and Beacon AAA full-weight', () => {
        const tokensCss = fs.readFileSync(path.join(webDir, 'tokens.css'), 'utf8');
        assert.match(tokensCss, /--fw-regular:\s*400;/);
        assert.match(tokensCss, /--fw-bold:\s*700;/);

        const darkFwMatches = [...tokensCss.matchAll(/--fw-regular:\s*(\d+);/g)].map((m) => Number(m[1]));
        const darkCompensated = darkFwMatches.filter((w) => w < 400);
        assert.equal(darkCompensated.length, 2, 'tokens.css must set dark --fw-regular for both explicit dark and prefers-color-scheme');
        for (const w of darkCompensated) {
            assert.ok(w >= 350 && w < 400, `dark --fw-regular (${w}) must stay in [350, 399] so static fonts never snap to 300 Light`);
        }

        const beaconCss = fs.readFileSync(path.join(webDir, 'themes/beacon.css'), 'utf8');
        assert.match(beaconCss, /--fw-regular:\s*400;/);
        assert.match(beaconCss, /--fw-bold:\s*700;/);

        for (const rel of ['app.css']) {
            const css = fs.readFileSync(path.join(webDir, rel), 'utf8');
            assert.match(css, /font-weight:\s*var\(--fw-regular\);/, `${rel} must apply var(--fw-regular)`);
            const hardcoded = [...css.matchAll(/font-weight:\s*(?:400|500|600|650|700)\s*;/g)];
            assert.equal(hardcoded.length, 0, `${rel} must not contain hardcoded numeric font-weight declarations`);
        }

        const sub400Fonts = [
            'atkinson', 'bitter', 'dm-sans', 'figtree', 'geist', 'ibm-plex', 'inter',
            'jetbrains-mono', 'literata', 'plus-jakarta-sans', 'public-sans',
            'recursive', 'space-grotesk', 'work-sans',
        ];
        for (const id of sub400Fonts) {
            const entry = registry.fonts.find((f) => f.id === id);
            assert.ok(entry?.css, `Expected font ${id} in registry`);
            const css = fs.readFileSync(path.join(webDir, entry.css.replace(/^\//, '')), 'utf8');
            const ranges = [...css.matchAll(/font-weight:\s*(\d+)\s+(\d+)\s*;/g)];
            assert.ok(ranges.length > 0, `${entry.css} must declare variable font-weight ranges`);
            for (const m of ranges) {
                assert.ok(Number(m[1]) <= 300, `${entry.css} min font-weight (${m[1]}) must be <= 300 for dark-mode optical weight`);
            }
            assert.ok(
                css.includes(`:root[data-font="${id}"]:not([data-theme="beacon"])`),
                `${entry.css} must scope dark-mode weights per font while excluding beacon AAA`,
            );
            const fwReg = Number(css.match(/--fw-regular:\s*(\d+);/)?.[1]);
            const fwMed = Number(css.match(/--fw-medium:\s*(\d+);/)?.[1]);
            const fwSemi = Number(css.match(/--fw-semibold:\s*(\d+);/)?.[1]);
            const fwBold = Number(css.match(/--fw-bold:\s*(\d+);/)?.[1]);
            assert.ok(
                fwReg >= 315 && fwReg < fwMed && fwMed < fwSemi && fwSemi < fwBold && fwBold <= 585,
                `${entry.css} dark weights must be strictly monotonic and <= 585 bold (got ${fwReg}/${fwMed}/${fwSemi}/${fwBold})`,
            );
        }
    });

    it('passes WCAG AA contrast in Desktop settings UI (desktop/ui/style.css) and bans undefined/hardcoded error tokens in app.css', () => {
        const appCss = fs.readFileSync(path.join(webDir, 'app.css'), 'utf8');
        assert.equal(appCss.includes('var(--row-hover)'), false, 'app.css must not reference undefined --row-hover');
        assert.equal(appCss.includes('#d93025'), false, 'app.css must use var(--error-fg) instead of hardcoded #d93025');
        assert.equal(appCss.includes('#e5534b'), false, 'app.css must use var(--error-fg) instead of hardcoded #e5534b');

        const desktopCss = fs.readFileSync(path.resolve(webDir, '../desktop/ui/style.css'), 'utf8');
        const lightBlock = desktopCss.split('@media (prefers-color-scheme: dark)')[0] ?? desktopCss;
        const darkBlock = desktopCss.split('@media (prefers-color-scheme: dark)')[1] ?? '';
        const parseVars = (src: string) => {
            const m = new Map<string, string>();
            for (const hit of src.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
                m.set(hit[1]!, hit[2]!.toLowerCase());
            }
            return m;
        };
        const light = parseVars(lightBlock);
        const dark = new Map([...light, ...parseVars(darkBlock)]);
        const desktopPairs: ReadonlyArray<readonly [string, string, number]> = [
            ['--text', '--bg', 4.5],
            ['--text', '--surface', 4.5],
            ['--muted', '--surface', 4.5],
            ['--accent-fg', '--accent', 4.5],
            ['--danger-fg', '--danger', 4.5],
            ['--ok', '--bg', 4.5],
            ['--warn', '--bg', 4.5],
            ['--input-border', '--bg', 3.0],
        ];
        for (const [mode, vars] of [
            ['light', light],
            ['dark', dark],
        ] as const) {
            for (const [fgKey, bgKey, min] of desktopPairs) {
                const fg = vars.get(fgKey);
                const bg = vars.get(bgKey);
                assert.ok(fg && bg, `desktop/ui ${mode} missing ${fgKey} or ${bgKey}`);
                const ratio = contrastRatio(fg, bg);
                assert.ok(
                    ratio >= min,
                    `desktop/ui ${mode} ${fgKey}(${fg}) on ${bgKey}(${bg}) = ${ratio.toFixed(2)}:1 < ${min}:1`,
                );
            }
        }
    });
});
