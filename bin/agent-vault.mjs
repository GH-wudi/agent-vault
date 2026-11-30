#!/usr/bin/env node
import { runCli } from '../src/cli.mjs';

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    process.exit(0);
  }
});

try {
  const exitCode = await runCli(process.argv.slice(2));
  if (typeof exitCode === 'number' && exitCode !== 0) {
    process.exitCode = exitCode;
  }
} catch (err) {
  process.stderr.write(`Error: ${err?.message || err}\n`);
  process.exitCode = 1;
}
