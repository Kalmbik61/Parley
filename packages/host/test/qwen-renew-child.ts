/** Отдельный процесс-«хост» для теста: начинает обновление входа Qwen и гибнет по команде теста. */
import { qwenOwnAdapter } from '@parley/core';
import { renewLogin } from '../src/own-sandbox/login-renew.js';

const [root, userHome, cli, extraEnv, extraProfile] = process.argv.slice(2) as [string, string, string, string, string];
const quiet = { info() {}, warn() {}, error() {} };
const held = qwenOwnAdapter.login.held!;
await renewLogin({ root, userHome, held, account: held.account({}, {}, new Set()), cli, log: quiet, extraEnv: JSON.parse(extraEnv) as Record<string, string>, extraProfile });
