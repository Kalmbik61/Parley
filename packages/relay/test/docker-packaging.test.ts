import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const dockerfile = readFileSync(new URL('packages/relay/Dockerfile', root), 'utf8');
const stages = dockerfile.split(/^FROM /m).slice(1);
const build = stages[0]!;
const runtime = stages.at(-1)!;

describe('relay image packaging', () => {
  it('builds the guest client from locked workspace sources without install hooks', () => {
    expect(build).toMatch(/pnpm install[^\n]*--frozen-lockfile[^\n]*--ignore-scripts/);
    expect(build).toMatch(/pnpm install[^\n]*--filter @parley\/desktop(?:\s|$)/);
    expect(build).toMatch(/pnpm install[^\n]*--filter @parley\/remote-client\.\.\./);
    for (const name of ['desktop', 'noise', 'remote-client']) {
      expect(build).toContain(`COPY packages/${name} packages/${name}`);
    }
    expect(build.indexOf('pnpm --filter @parley/remote-client... build')).toBeGreaterThan(-1);
    expect(build.indexOf('pnpm --filter @parley/desktop build:guest'))
      .toBeGreaterThan(build.indexOf('pnpm --filter @parley/remote-client... build'));
  });

  it('copies only the relay deployment and guest output into a non-root runtime', () => {
    expect(runtime.match(/^COPY .+$/gm)).toEqual([
      'COPY --from=build /out/ ./',
      'COPY --from=build --chown=node:node /repo/packages/desktop/out/guest/ ./guest/',
    ]);
    expect(runtime).toContain('WORKDIR /app');
    expect(runtime).toContain('chmod -R a=rX /app/guest');
    expect(runtime).toContain('USER node');
    expect(runtime).not.toMatch(/\b(?:pnpm|corepack|npm install)\b/);
  });

  it('excludes prebuilt outputs and local dependencies from the source context', () => {
    const ignored = readFileSync(new URL('.dockerignore', root), 'utf8').split(/\r?\n/);
    for (const path of ['**/dist', '**/out', '**/node_modules']) expect(ignored).toContain(path);
    expect(ignored.filter(line => line.startsWith('!'))).toEqual([]);
  });
});
