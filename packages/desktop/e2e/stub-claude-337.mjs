#!/usr/bin/env node
// Заглушка Claude Code для e2e агентов v2: версия всегда >= 2.1.337,
// чтобы проба хоста видела agentRuns. Всё остальное делегируется stub-echo-agent.mjs.

if (process.argv[2] === '--version') {
  process.stdout.write('2.1.337 (Claude Code)\n');
  process.exit(0);
}

await import('./stub-echo-agent.mjs');
