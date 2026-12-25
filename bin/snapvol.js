#!/usr/bin/env node

import { runCli } from '../src/cli.js';

const exitCode = await runCli();
if (typeof exitCode === 'number') {
  process.exitCode = exitCode;
}
