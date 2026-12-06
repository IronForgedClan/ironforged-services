#!/usr/bin/env node
/**
 * Appends coverage/coverage-summary.json totals to $GITHUB_STEP_SUMMARY. Run by CI's library test job.
 * Optional soft floor: --min-lines=35 (or COVERAGE_MIN_LINES) fails the process
 * if line coverage on the configured surface is below that percent.
 */
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const summaryPath = resolve(
  args.find((a) => !a.startsWith('--')) || 'coverage/coverage-summary.json',
);
const minFlag = args.find((a) => a.startsWith('--min-lines='));
const minLines = Number(
  minFlag ? minFlag.slice('--min-lines='.length) : process.env.COVERAGE_MIN_LINES || '',
);

const lines = ['### Coverage', ''];
let linePct = null;

if (!existsSync(summaryPath)) {
  lines.push('_No coverage-summary.json found._', '');
} else {
  const data = JSON.parse(readFileSync(summaryPath, 'utf8'));
  const total = data.total || {};
  const row = (key) => {
    const block = total[key] || {};
    const pct = typeof block.pct === 'number' ? `${block.pct.toFixed(1)}%` : 'n/a';
    return `| ${key} | ${pct} | ${block.covered ?? '—'} / ${block.total ?? '—'} |`;
  };
  lines.push('| Metric | % | Covered / Total |', '|---|---|---|');
  for (const key of ['lines', 'statements', 'functions', 'branches']) {
    lines.push(row(key));
  }
  lines.push('');
  if (typeof total.lines?.pct === 'number') linePct = total.lines.pct;
  if (Number.isFinite(minLines)) {
    lines.push(`Soft floor: **${minLines}%** lines (scoped unit surface).`, '');
  }
}

const md = lines.join('\n');
const out = process.env.GITHUB_STEP_SUMMARY;
if (out) appendFileSync(out, md + '\n', 'utf8');
else process.stdout.write(md + '\n');

if (Number.isFinite(minLines)) {
  if (linePct == null) {
    console.error(`coverage floor ${minLines}% requested but no line pct in ${summaryPath}`);
    process.exit(1);
  }
  if (linePct + 1e-9 < minLines) {
    console.error(`Line coverage ${linePct.toFixed(1)}% is below floor ${minLines}%`);
    process.exit(1);
  }
}
