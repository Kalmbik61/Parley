#!/usr/bin/env node
// Synthetic Claude CLI: no network, files, credentials, or model calls.
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.304 (Claude Code)');
} else if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: false }));
  process.exitCode = 1;
} else if (args[0] === 'auth' && args[1] === 'login') {
  console.log('Fixture login ready. Type fixture and press Enter.');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => {
    if (data.includes('fixture')) console.log('Fixture input received; awaiting cancellation.');
  });
} else {
  console.error('Unexpected fixture command:', args.join(' '));
  process.exitCode = 1;
}
