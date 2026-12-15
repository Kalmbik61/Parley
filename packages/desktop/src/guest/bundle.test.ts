import { expect, it } from 'vitest';
import { build } from 'vite';
import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
    expect(readFileSync('src/guest/index.html', 'utf8')).toContain('no-referrer');
  } finally { delete process.env.VITE_GUEST_BUNDLE_PROBE; }
}, 30000);

it('keeps normal text and controls readable in both guest palettes', () => {
  const css = readFileSync('src/guest/styles.css', 'utf8');
  const luminance = (hex: string) => {
    const channels = hex.slice(1).match(/../g)!.map(value => Number.parseInt(value, 16) / 255)
      .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return channels[0]! * .2126 + channels[1]! * .7152 + channels[2]! * .0722;
  };
  const palettes = [...css.matchAll(/--guest-bg: (#[a-f0-9]{6}); --guest-surface: (#[a-f0-9]{6}); --guest-text: (#[a-f0-9]{6}); --guest-muted: (#[a-f0-9]{6}); --guest-line: (#[a-f0-9]{6}); --guest-accent: (#[a-f0-9]{6});/g)];
  expect(palettes.length).toBeGreaterThanOrEqual(2);
  for (const palette of palettes) {
    for (const foreground of [palette[3]!, palette[4]!, palette[6]!]) {
      for (const background of [palette[1]!, palette[2]!]) {
        const [min, max] = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
        expect((max! + .05) / (min! + .05)).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});
