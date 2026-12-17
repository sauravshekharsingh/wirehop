#!/usr/bin/env node
import { main } from './cli.js';

// pnpm and npm run scripts from the workspace root; INIT_CWD is where the user
// actually typed the command, which is what relative paths should mean.
const cwd = process.env.INIT_CWD ?? process.cwd();

const code = await main(process.argv.slice(2), {
  out: (text) => void process.stdout.write(`${text}\n`),
  err: (text) =>
    void process.stderr.write(text.endsWith('\n') || text.startsWith('\r') ? text : `${text}\n`),
  env: process.env,
  cwd,
  isTty: process.stderr.isTTY === true,
});
process.exitCode = code;
