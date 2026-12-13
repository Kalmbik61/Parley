/** Отдельный процесс-«хост» для теста: начинает служебное обновление входа и гибнет вместе с тестовой командой `kill`. */
import { kimiOwnAdapter, ownKimiAccount } from '@parley/core';
import { renewLogin } from '../src/own-sandbox/login-renew.js';

const [root, userHome, cli, extraEnv] = process.argv.slice(2) as [string, string, string, string];
const quiet = { info() {}, warn() {}, error() {} };
await renewLogin({ root, userHome, held: kimiOwnAdapter.login.held!, account: ownKimiAccount({}, {}, new Set(['credentials/kimi-code.json'])), cli, log: quiet, extraEnv: JSON.parse(extraEnv) as Record<string, string> });
