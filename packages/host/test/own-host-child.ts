/**
 * Отдельный процесс-«хост» для теста меток (12.8): готовит запуск под общей песочницей, поднимает его в pty и ждёт.
 * `stop` на входе — обычная остановка с добиванием; SIGKILL извне — гибель хоста.
 */
import path from 'node:path';
import type { OwnCliAdapter } from '@parley/core';
import { prepareOwnSandboxRun } from '../src/own-sandbox/run.js';
import { spawnPty } from '../src/pty/pty-process.js';

const [clonePath, projectPath, hostPort] = process.argv.slice(2) as [string, string, string];
const adapter: OwnCliAdapter = {
  provider: 'stub', env: () => ({}), args: [], login: { files: () => [] }, feedRoot: ({ state }) => path.join(state, 'stub'),
  proxy: { domains: ['api.stub.test'], via: 'env' }, mcp: 'json-file', signals: 'http-hooks', readAllow: () => [], secretEnv: [],
};
const detach = 'const c=require("child_process").spawn("/bin/sleep",["600"],{detached:true,stdio:"ignore"});c.unref();require("fs").writeFileSync(process.argv[1],String(c.pid))';
const run = await prepareOwnSandboxRun({
  adapter, clonePath, projectPath, hostPort: Number(hostPort), inherited: process.env, planEnv: { TMPDIR: path.join(clonePath, '.parley-tmp') },
  cli: '/bin/sh', args: ['-c', '"$1" -e "$2" "$PWD/sleep.pid" </dev/null >/dev/null 2>&1; exec /bin/sleep 600', 'sh', process.execPath, detach],
});
const proc = spawnPty({ command: run.command, args: run.args, cwd: run.cwd, env: run.env, killGroup: true, ownSandboxRunService: run.runService }, { cols: 80, rows: 24 });
proc.onExit(() => process.exit(0));
process.stdin.on('data', () => proc.kill());
