#!/usr/bin/env node
import { main } from '../src/cli.mjs';
import { printable } from '../src/output.mjs';

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const message = error.code === 'ENOENT' && error.path === 'git'
    ? 'Git was not found on PATH. Install Git 2.43 or later.'
    : error.message;
  process.stderr.write(`mergecue: ${printable(message)}\n`);
  process.exitCode = 2;
}
