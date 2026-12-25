/**
 * Настоящий хост в отдельном процессе для испытания перевода бэклога: на названном шаге он убивает себя SIGKILL, как при
 * отключении питания. Дом — только переданный; проверки программ провайдеров не подключены.
 */
import { startHost } from '../src/host.js';

const [home, stopAt] = process.argv.slice(2) as [string, string | undefined];
if (process.env['PARLEY_HOME'] !== home) throw new Error('The sandbox home must come from the caller');
await startHost({ home, idleMs: 120_000, onTaskTransition: (step) => { if (step === stopAt) process.kill(process.pid, 'SIGKILL'); } });
process.stdout.write('ready\n');
