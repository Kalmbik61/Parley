/**
 * Обрывы хоста для `src/flow/crash.test.ts`: оборачивает шаги движка и убивает процесс хоста (SIGKILL) в первой точке из
 * `$FLOW_LAB/crashes.json`, `['имя', 'before' | 'after']`. Точку вычёркивает до обрыва, и следующий хост ждёт уже следующую.
 */
import { registerHooks } from 'node:module';

const STEPS = {
  '@parley/core': ['createPendingSession', 'beginFlowStage', 'beginFlowProcess', 'submitFlow', 'beginFlowCapture', 'finishFlowStage', 'publishFlow', 'finishFlowStop', 'settleFlowStep'],
  './git.js': ['claimCopy', 'saveArtifacts', 'takeSnapshot', 'moveFlowHead', 'issueBranch', 'removeFlowCopy'],
  './processes.js': ['closeFlowProcess'],
};
const source = (url, names) => `import * as real from ${JSON.stringify(url)};
export * from ${JSON.stringify(url)};
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.env.FLOW_LAB + '/crashes.json';
const die = (name, when) => {
  const [next, ...rest] = JSON.parse(readFileSync(file, 'utf8'));
  if (next?.[0] !== name || next[1] !== when) return;
  writeFileSync(file, JSON.stringify(rest));
  process.kill(process.pid, 'SIGKILL');
  for (;;);
};
const wrap = (name) => async (...args) => { die(name, 'before'); const result = await real[name](...args); die(name, 'after'); return result; };
${names.map((name) => `export const ${name} = wrap('${name}');`).join('\n')}`;

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    return STEPS[specifier] && /\/host\/src\/flow\/[^/]+$/.test(context.parentURL ?? '')
      ? { url: `flow-crash:${specifier}#${found.url}`, shortCircuit: true } : found;
  },
  load(url, context, next) {
    if (!url.startsWith('flow-crash:')) return next(url, context);
    const at = url.indexOf('#');
    return { format: 'module', source: source(url.slice(at + 1), STEPS[url.slice('flow-crash:'.length, at)]), shortCircuit: true };
  },
});
