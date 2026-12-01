#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import pc from 'picocolors';

const CLI_VERSION = '0.1.0';

function printScaffoldNotice(commandName: string): void {
  console.log(pc.yellow(`syne ${commandName} is scaffolded and not implemented yet.`));
}

/** Builds the `syne` CLI program with all v0.1 subcommands and options. */
export function createProgram(): Command {
  const program = new Command();

  program
    .name('syne')
    .description('System Map Engine — sync real architecture from codebase into AI-ready snapshots')
    .version(CLI_VERSION);

  program
    .command('scan [path]')
    .description('Scan codebase and generate .syne/snapshot.json and Mermaid architecture map')
    .option('-o, --out <dir>', 'Output directory', '.syne')
    .option('-f, --format <format>', 'Output format (json|mermaid|both)', 'both')
    .option('--max-depth <n>', 'Maximum module collapse depth')
    .option('--json', 'Print machine-readable summary metadata')
    .option('--dry-run', 'Run scan without writing output files')
    .action(() => {
      printScaffoldNotice('scan');
    });

  program
    .command('diff [path]')
    .description('Detect architecture drift between persisted snapshot and live codebase')
    .option('-s, --snapshot <file>', 'Baseline snapshot path', '.syne/snapshot.json')
    .option('--json', 'Print structured drift report as JSON')
    .option('--fail-on-drift', 'Exit with code 2 when drift is detected')
    .action(() => {
      printScaffoldNotice('diff');
    });

  program
    .command('check [path]')
    .description('Evaluate architecture rules against snapshot or live codebase')
    .option('-c, --config <file>', 'Rules config file path', '.syne/rules.json')
    .option('-s, --snapshot <file>', 'Snapshot file path', '.syne/snapshot.json')
    .option('--live', 'Run a live in-memory scan instead of reading persisted snapshot')
    .option('--json', 'Print structured check result as JSON')
    .option('--strict', 'Treat warning-level violations as failures')
    .action(() => {
      printScaffoldNotice('check');
    });

  program
    .command('context <target>')
    .description('Extract a token-efficient N-hop context slice for a module, route, model, or service')
    .option('-s, --snapshot <file>', 'Snapshot file path', '.syne/snapshot.json')
    .option('-d, --depth <n>', 'Neighborhood hop radius (max 3)', '1')
    .option('-f, --format <format>', 'Output format (markdown|json)', 'markdown')
    .option('--max-tokens <n>', 'Approximate token budget', '1500')
    .action(() => {
      printScaffoldNotice('context');
    });

  return program;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const program = createProgram();
  await program.parseAsync(process.argv);
}
