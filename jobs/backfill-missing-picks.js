#!/usr/bin/env bun
'use strict';

require('dotenv').config();
const knex = require('knex');
const { knexConfig } = require('./evaluate-achievements');
const { runMissingPicksJob } = require('../missing-picks');

function usage() {
  return `Usage:
  bun run picks:backfill -- --league-id <id> --week <completed-week> [--dry-run]

Uses standings through the preceding week. Equidistant players without a bye
are skipped. Dry runs select random pairs again each time; actual pairs may differ.`;
}

function parseArguments(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const options = {};
  const flags = { '--league-id': 'leagueId', '--week': 'week' };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--dry-run') { options.dryRun = true; continue; }
    const [flag] = argument.split('=');
    if (!Object.hasOwn(flags, flag)) throw new Error(`Unknown argument: ${argument}`);
    const value = argument.includes('=') ? argument.slice(flag.length + 1) : argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
    options[flags[flag]] = value;
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) { console.log(usage()); return; }
  const db = knex(knexConfig());
  try {
    console.log(JSON.stringify(await runMissingPicksJob(db, options), null, 2));
  } finally {
    await db.destroy();
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = { parseArguments };
