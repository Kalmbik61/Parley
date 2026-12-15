import { expect, it } from 'vitest';
import { build } from 'vite';
import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseTokens, resolveColor } from '../renderer/test-utils/css-tokens.js';
import { contrastRatio } from '../renderer/test-utils/contrast.js';

it('builds a static guest entry with no native, private, phone or environment modules', async () => {
  const modules: string[] = [];
  const secret = 'SYNTHETIC_ENV_MUST_NOT_SHIP';
  process.env.VITE_GUEST_BUNDLE_PROBE = secret;
  try {
    const result = await build({
      configFile: resolve('vite.guest.config.ts'), logLevel: 'silent', build: { write: false, minify: false },
      plugins: [{ name: 'inspect-guest-graph', moduleParsed(info) { modules.push(info.id); } }],
    });
    const bundles = Array.isArray(result) ? result : [result];
    const output = bundles.flatMap(bundle => 'output' in bundle ? bundle.output : []);
    expect(output.some(asset => asset.fileName === 'index.html')).toBe(true);
    const graph = modules.join('\n');
    expect(graph).toContain('/remote-client/dist/guest.js');
    expect(graph).not.toMatch(/electron|__vite-browser-external|\/preload\/|\/src\/main\/|\/renderer\/(?:stores|voice)\/|\/remote-client\/dist\/(?:pair|supervisor|client|actions|host-store)\.js/);
    expect(modules.filter(id => id.startsWith('node:') || builtinModules.includes(id))).toEqual([]);
    const js = output.filter(asset => asset.type === 'chunk').map(asset => asset.code).join('\n');
    expect(js).not.toContain(secret);
    expect(js).not.toMatch(/window\.parley|ParleyBridge|getUserMedia|process\.env/);
    const css = output.filter(asset => asset.type === 'asset' && asset.fileName.endsWith('.css')).map(asset => asset.source).join('\n');
    expect(css).toContain('@font-face');
    expect(css).toContain('Figtree');
    expect(css).toContain('Caprasimo');
    expect(css).toContain('--font-heading:');
    expect(css).toContain('--radius-sm:');
    expect(css).toContain('.size-6');
    expect(css).toContain('.bg-editor-surface');
    expect(css).not.toMatch(/(?:url\(|@import\s+)["']?https?:/);
    expect(output.filter(asset => /\.ttf$/.test(asset.fileName))).toHaveLength(2);
    expect(readFileSync('src/guest/index.html', 'utf8')).toContain('no-referrer');
  } finally { delete process.env.VITE_GUEST_BUNDLE_PROBE; }
}, 30000);

it('inherits the complete Desktop theme without overriding shared controls', () => {
  const css = readFileSync('src/guest/styles.css', 'utf8');
  expect(css).toContain('@import "../renderer/styles/tokens.css"');
  expect(css).toContain('@import "../renderer/styles/base.css"');
  for (const source of ['browser', 'ui', 'chat', 'shell/Resizer.tsx', 'components/rooms/PortableMarkdown.tsx', 'components/MarkdownBoundary.tsx']) {
    expect(css).toContain(`@source "../renderer/${source}"`);
  }
  expect(css).not.toMatch(/\.guest-page\s+(?:button|select|input)\b/);
  expect(css).not.toMatch(/--guest-[\w-]+:\s*#/);
  expect(css).not.toMatch(/--(?:background|foreground|editor-surface|primary|border):/);
  const aliases = new Map([...css.matchAll(/(--guest-[\w-]+):\s*var\((--[\w-]+)\);/g)].map(match => [match[1]!, match[2]!]));
  expect(Object.fromEntries(aliases)).toMatchObject({
    '--guest-bg': '--background', '--guest-surface': '--editor-surface', '--guest-text': '--foreground',
    '--guest-muted': '--muted-foreground', '--guest-line': '--border', '--guest-accent': '--primary',
  });
  const tokens = parseTokens(readFileSync('src/renderer/styles/tokens.css', 'utf8'));
  for (const theme of ['light', 'dark'] as const) {
    for (const foreground of ['--guest-text', '--guest-muted', '--guest-accent']) {
      for (const background of ['--guest-bg', '--guest-surface']) {
        expect(contrastRatio(resolveColor(tokens, theme, aliases.get(foreground)!).rgb, resolveColor(tokens, theme, aliases.get(background)!).rgb)).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrastRatio(resolveColor(tokens, theme, '--primary-foreground').rgb, resolveColor(tokens, theme, '--primary').rgb)).toBeGreaterThanOrEqual(4.5);
  }
});
