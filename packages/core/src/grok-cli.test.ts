import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchLatestVersion } from './cli-updates.js';
import { CLI_TOOLS } from './cli-tools.js';
import { byFamily, loadProviders, providerReadiness } from './providers.js';
import { findRunnerBinary } from './work/find-binary.js';

let home: string;
let env: NodeJS.ProcessEnv;
const registry = () => loadProviders(path.join(home, 'providers.json'));
const readiness = async (signedIn: boolean | null = null) => {
  const { grok } = await registry();
  expect(grok).toBeDefined();
  if (grok === undefined) throw new Error('missing built-in Grok provider');
  return providerReadiness(grok, { env, signedIn });
};

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-grok-cli-'));
  env = { HOME: home, PATH: path.join(home, 'path'), XAI_API_KEY: 'synthetic-not-a-key', GROK_API_KEY: 'synthetic-not-a-key' };
});

afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function stub(relative: string, version: string, protocol?: number): Promise<string> {
  const binary = path.join(home, relative);
  await mkdir(path.dirname(binary), { recursive: true });
  await writeFile(binary, `#!${process.execPath}
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY) process.exit(8);
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log(${JSON.stringify(version)});
} else if (args.join(' ') === '--no-auto-update agent --no-leader stdio') {
  const rl = require('node:readline').createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: ${JSON.stringify(protocol)}, agentInfo: { name: 'grok' } } }));
    }
  });
} else process.exit(9);
`, { mode: 0o700 });
  return binary;
}

describe('Grok Build registry and CLI detection', () => {
  it('registers Grok as its own family and never dispatches it to Claude Code', async () => {
    const { grok } = await registry();
    expect(grok).toMatchObject({ id: 'grok', family: 'grok', runner: { command: 'grok' } });
    const branches = { claude: 'claude', codex: 'codex', qwen: 'qwen', opencode: 'opencode', neutral: 'neutral' };
    expect(byFamily('grok', branches)).toBe('neutral');
    expect(byFamily('grok', { ...branches, grok: 'grok' })).toBe('grok');
  });

  it('reports a missing executable and honors the native installer path', async () => {
    expect(await readiness()).toMatchObject({ needs: 'cli', version: null });
    const native = await stub('.grok/bin/grok', 'grok 1.0.97 (945b2101f8a1)', 1);
    expect(await findRunnerBinary('grok', env)).toBe(native);
    const onPath = await stub('path/grok', 'grok 1.0.97 (945b2101f8a1)', 1);
    expect(await findRunnerBinary('grok', env)).toBe(onPath);
  });

  it('starts a CLI with an older, the floor or an unreadable version', async () => {
    for (const [output, version] of [
      ['grok 1.0.91 (b06756fd6256)', '1.0.91'], ['grok 1.0.97 (945b2101f8a1)', '1.0.97'], ['some-other-tool 1.0.92', null],
    ] as const) {
      await stub('path/grok', output, 1);
      expect(await readiness()).toMatchObject({ needs: null, version });
    }
  });

  it('rejects a CLI without the supported ACP protocol', async () => {
    await stub('path/grok', 'grok 1.0.97 (945b2101f8a1)', 2);
    expect(await readiness()).toMatchObject({ needs: 'cli', version: '1.0.97' });
  });

  it('allows an ACP-ready first session without claiming auth and gates a known rejection', async () => {
    await stub('path/grok', 'grok 1.0.97 (945b2101f8a1)', 1);
    expect(await readiness()).toMatchObject({ needs: null, version: '1.0.97' });
    expect(await readiness(false)).toMatchObject({ needs: 'sign-in', version: '1.0.97' });
  });

  it('uses the official stable installer and update channel', async () => {
    expect(CLI_TOOLS.grok.install.url).toBe('https://x.ai/cli/install.sh');
    expect(CLI_TOOLS.grok.updatePlan('standalone')).toEqual({ kind: 'run', args: ['update', '--stable'] });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('1.0.92\n'));
    expect(await fetchLatestVersion(CLI_TOOLS.grok.latest, fetchImpl)).toBe('1.0.92');
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://x.ai/cli/stable');
  });
});
