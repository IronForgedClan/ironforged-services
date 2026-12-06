#!/usr/bin/env node
/**
 * Appends Vitest JSON results and the version to $GITHUB_STEP_SUMMARY. Run by CI after each test job.
 * Safe to run locally: prints to stdout when GITHUB_STEP_SUMMARY is unset.
 *
 * Usage: node scripts/ci-summary.mjs [path-to-vitest-json] [also-ran-line...]
 */
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const reportPath = resolve(process.argv[2] || 'tmp/vitest-report.json');
const alsoRan = process.argv.slice(3);

let version = 'unknown';
try {
  version = JSON.parse(readFileSync(resolve('version.json'), 'utf8')).version || version;
} catch {
  /* optional */
}

let name = 'CI';
try {
  name = JSON.parse(readFileSync(resolve('version.json'), 'utf8')).name || name;
} catch {
  /* optional */
}

const lines = [];
lines.push(`## ${name} CI — v${version}`);
lines.push('');

if (!existsSync(reportPath)) {
  lines.push('### Results');
  lines.push('');
  lines.push(`_No report at \`${reportPath}\` (tests may have failed before writing JSON)._`);
} else {
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const passed = report.numPassedTests ?? 0;
  const failed = report.numFailedTests ?? 0;
  const skipped = report.numPendingTests ?? report.numTodoTests ?? 0;
  const total = report.numTotalTests ?? passed + failed + skipped;
  const start = report.startTime ?? 0;
  // Vitest json may omit endTime; derive from suite wall times when present
  let durationMs = 0;
  if (Array.isArray(report.testResults)) {
    for (const suite of report.testResults) {
      if (typeof suite.endTime === 'number' && typeof suite.startTime === 'number') {
        durationMs += suite.endTime - suite.startTime;
      }
    }
  }
  const durationLabel =
    durationMs > 0 ? `${(durationMs / 1000).toFixed(1)}s` : start ? 'see log' : 'n/a';

  lines.push('### Results');
  lines.push('');
  lines.push(
    `**${passed}** passed · **${failed}** failed · **${skipped}** skipped · **${total}** total · ${durationLabel}`,
  );
  lines.push('');

  if (Array.isArray(report.testResults) && report.testResults.length > 0) {
    lines.push('### Suites');
    lines.push('');
    lines.push('| Suite | Status | Assertions |');
    lines.push('|---|---|---|');
    for (const suite of report.testResults) {
      const file = String(
        suite.name || suite.assertionResults?.[0]?.ancestorTitles?.[0] || 'unknown',
      )
        .replace(process.cwd().replace(/\\/g, '/') + '/', '')
        .replace(/\\/g, '/');
      const short = file.replace(/^.*\/(src|test)\//, '$1/');
      const status =
        suite.status === 'passed' || suite.status === 'failed' ? suite.status : suite.status || '?';
      const n = Array.isArray(suite.assertionResults) ? suite.assertionResults.length : '—';
      lines.push(`| \`${short}\` | ${status} | ${n} |`);
    }
    lines.push('');

    const failedCases = [];
    for (const suite of report.testResults) {
      for (const a of suite.assertionResults || []) {
        if (a.status === 'failed') {
          failedCases.push(`- \`${a.fullName || a.title}\``);
        }
      }
    }
    if (failedCases.length) {
      lines.push('### Failures');
      lines.push('');
      lines.push(...failedCases);
      lines.push('');
    }
  }
}

if (alsoRan.length) {
  lines.push('### Also ran');
  lines.push('');
  for (const item of alsoRan) {
    lines.push(`- ${item}`);
  }
  lines.push('');
}

const markdown = lines.join('\n');
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath) {
  appendFileSync(summaryPath, markdown + '\n', 'utf8');
} else {
  process.stdout.write(markdown + '\n');
}
