import path from 'node:path';
import { existsSync } from 'node:fs';
import { ownSandboxAdapter, ownProviderHost, OwnLoginError, type OwnCliAdapter, type ProviderEntry } from '@parley/core';
import { secretStrings } from '../own-sandbox/run.js';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
function login(source: string): Record<string, unknown> {
  try {
    const value = JSON.parse(source);
    if (Object.keys(object(value)).length > 0) return object(value);
  } catch { /* Never include credential text in an error. */ }
  throw new OwnLoginError('unsupported', 'The selected provider sign-in is not a JSON object');
}
function accessOnly(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(accessOnly);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, /^refresh(?:.?token)?$/i.test(key) ? '' : accessOnly(item)]));
  return value;
}
const apiHosts: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['api.anthropic.com'], openai: ['api.openai.com', 'chatgpt.com'], google: ['generativelanguage.googleapis.com'],
  xai: ['api.x.ai'], opencode: ['opencode.ai'], kimi: ['api.moonshot.ai'], qwen: ['dashscope.aliyuncs.com'],
};

/** A model selects one OpenCode integration, one credential record and its HTTPS destination. */
export function guestSandboxAdapter(entry: ProviderEntry, model: string | null): OwnCliAdapter | undefined {
  if (entry.id === 'codex') {
    const base = ownSandboxAdapter(entry, undefined, true)!;
    const proxy = { ...base.proxy, domains: [...base.proxy.domains] };
    return { ...base, proxy, login: { ...base.login, files: home => base.login.files(home).map(file => ({ ...file,
      prepare(source, now) {
        const auth = login(source);
        if (auth.auth_mode === 'apikey' || (auth.auth_mode == null && auth.tokens === undefined && typeof auth.OPENAI_API_KEY === 'string')) {
          if (typeof auth.OPENAI_API_KEY !== 'string' || auth.OPENAI_API_KEY === '') throw new OwnLoginError('missing', 'The selected Codex API key is empty');
          proxy.domains = ['api.openai.com'];
          return JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: auth.OPENAI_API_KEY });
        }
        proxy.domains = [...base.proxy.domains];
        return file.prepare!(source, now);
      },
    })) } };
  }
  if (entry.id !== 'opencode' && entry.id !== 'grok') return ownSandboxAdapter(entry, undefined, true);
  const base: OwnCliAdapter = {
    provider: entry.id, args: [], login: { files: () => [] }, env: () => ({}),
    feedRoot: ({ state }) => state, readAllow: () => [], secretEnv: [], signals: 'guest-acp', mcp: 'json-file',
    proxy: { domains: [], via: 'env' }, caEnv: 'NODE_EXTRA_CA_CERTS',
  };
  if (entry.id === 'grok') {
    return { ...base,
      env: ({ state }) => ({ GROK_HOME: path.join(state, 'grok'), GROK_NO_AUTO_UPDATE: '1' }),
      login: { homeEnv: 'GROK_HOME', files: home => {
        const files = [{ from: path.join(home, '.grok', 'auth.json'), to: 'grok/auth.json', prepare: (source: string) => JSON.stringify(accessOnly(login(source))) }];
        const cached = path.join(home, '.grok', 'auth-xai-subscription-token.json');
        if (existsSync(cached)) files.push({ from: cached, to: 'grok/auth-xai-subscription-token.json', prepare: source => JSON.stringify(accessOnly(login(source))) });
        return files;
      } },
      proxy: { domains: ['cli-chat-proxy.grok.com', 'api.x.ai'], via: 'env', signIn: 'auth.x.ai' },
    };
  }
  const integration = model?.split('/')[0];
  if (!integration || !model?.includes('/') || !/^[a-zA-Z0-9_-]+$/.test(integration)) {
    throw new OwnLoginError('unsupported', 'Select an OpenCode provider/model so its sign-in and destination can be isolated');
  }
  const config = entry.runner.env?.OPENCODE_CONFIG_CONTENT === undefined ? {} : login(entry.runner.env.OPENCODE_CONFIG_CONTENT);
  const provider = object(object(config.provider)[integration]);
  const address = object(provider.options).baseURL;
  const url = typeof address === 'string' ? new URL(address) : undefined;
  const host = typeof address === 'string' && !url?.username && !url?.password ? ownProviderHost({ ...entry, runner: { ...entry.runner, env: { ANTHROPIC_BASE_URL: address } } }) : null;
  const domains = typeof address === 'string' ? host === null ? [] : [host] : apiHosts[integration] ?? [];
  if (domains.length === 0) throw new OwnLoginError('unsupported', `The selected OpenCode integration ${integration} needs an explicit public HTTPS endpoint`);
  return { ...base,
    secretEnv: ['OPENCODE_PASSWORD'],
    seed: () => ({ folders: [], files: [], secrets: secretStrings(JSON.stringify(provider)) }),
    env: ({ state }) => ({ XDG_DATA_HOME: path.join(state, 'data'), XDG_CONFIG_HOME: path.join(state, 'config'), XDG_CACHE_HOME: path.join(state, 'cache'),
      XDG_STATE_HOME: path.join(state, 'local-state'), OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_FREE_MODELS: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: model?.split('#')[0], autoupdate: false, update: 'disable', share: 'disabled', automations: false,
        mcp: { servers: {} }, plugins: [], experimental: { opencode_api: false, codemode_agents: false, compaction_jobs: false }, provider: { [integration]: provider },
        permissions: [{ action: 'subagent', resource: '*', effect: 'deny' }, { action: 'webfetch', resource: '*', effect: 'deny' }, { action: 'websearch', resource: '*', effect: 'deny' }] }),
      OPENCODE_CLI_CONFIG_CONTENT: '{"highlights":false}',
    }),
    login: { homeEnv: 'XDG_DATA_HOME', files: home => [{ from: path.join(home, '.local', 'share', 'opencode', 'auth.json'), to: 'data/opencode/auth.json',
      prepare(source) {
        const selected = object(login(source)[integration]);
        if (Object.keys(selected).length === 0) throw new OwnLoginError('missing', `The selected OpenCode integration ${integration} is not signed in`);
        return JSON.stringify({ [integration]: accessOnly(selected) });
      },
    }] },
    proxy: { domains, via: 'env', ...(integration === 'openai' ? { signIn: 'auth.openai.com' } : {}) },
  };
}
