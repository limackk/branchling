#!/usr/bin/env node
/**
 * `seal <ID>` — the command line of the sealed contract (TL-747). Everything
 * it does is in `contract-seal.mjs`; this file exists because each command
 * names one script to start.
 *
 * Tests: `node --test scripts/tests/contract-seal.test.mjs`
 */
import { runSealCommand } from "./contract-seal.mjs";

export function run(argv) {
  return runSealCommand("seal", argv);
}

if (process.argv[1] && process.argv[1].endsWith("seal-task.mjs")) {
  process.exitCode = run(process.argv.slice(2));
}
