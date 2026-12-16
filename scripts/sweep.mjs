#!/usr/bin/env node
// Cross-repo secrets-scan sweep — runs secrets-scan.mjs (dry-run, json) against
// every git repo found under a parent directory and aggregates the result.
//
// Usage:
//   node scripts/sweep.mjs [parent_dir]
//   SWEEP_ROOT=/path/to/repos node scripts/sweep.mjs
//
// Default parent_dir: parent of this repo (../). On a typical layout where
// multiple sibling repos sit next to each other, this scans all of them.
//
// Writes:
//   docs/local/sweep-report_YYYY-MM-DD/sweep.json    (raw aggregate)
//   docs/local/sweep-report_YYYY-MM-DD/sweep.txt     (text summary)
//
// Exits 0 always (report-only); 2 only if parent_dir does not exist.
// A repo counts as "checked" only when the child exits 0 (dry-run) AND prints
// valid JSON; anything else is reported as a check failure, never as [OK].

import { readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);
const SCAN_SCRIPT = join(__dirname, 'secrets-scan.mjs');
const SCAN_ARGS = ['--all-tracked', '--dry-run', '--format=json'];

// secrets-scan.mjs exit codes: 0 = scanned (hits or not, under --dry-run),
// 1 = hits with --block (never passed here), 2 = config/usage error.
// Anything other than 0 means the child did not complete a dry-run scan as
// expected, so its stdout is not trusted even if it parses as JSON.
export const VALID_EXIT_CODES = Object.freeze([0]);

// Classify one child-process result into a repo entry.
// Entries with `error` count as "check failed"; others as "checked".
export function classifyScan(name, r) {
  if (r.error) {
    return { repo: name, error: r.error.message || String(r.error) };
  }
  if (!VALID_EXIT_CODES.includes(r.status)) {
    const how = r.status === null ? `signal ${r.signal || 'unknown'}` : `exit ${r.status}`;
    const detail = (r.stderr || '').trim();
    return { repo: name, error: `unexpected ${how}${detail ? `: ${detail}` : ''}` };
  }
  let data;
  try { data = JSON.parse(r.stdout); }
  catch (e) {
    return { repo: name, error: `parse: ${e.message}`, raw_stdout: String(r.stdout ?? '').slice(0, 500) };
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.hits)) {
    return { repo: name, error: 'parse: JSON has no hits array' };
  }
  return { repo: name, ...data };
}

export function summarize(repos) {
  let totalHits = 0;
  let totalFiles = 0;
  const reposChecked = [];
  const reposFailed = [];
  const reposWithHits = [];
  for (const r of repos) {
    if (r.error) { reposFailed.push(r); continue; }
    reposChecked.push(r);
    totalHits += r.hits.length;
    totalFiles += (r.scanned || 0);
    if (r.hits.length > 0) reposWithHits.push(r);
  }
  return { targets: repos.length, reposChecked, reposFailed, reposWithHits, totalHits, totalFiles };
}

// Overall verdict so "0 hits" is never read as "all clear" when nothing,
// or not everything, was actually checked.
export function verdict(s) {
  if (s.targets === 0) return 'NO TARGETS (nothing was checked)';
  if (s.reposFailed.length > 0) return `INCOMPLETE (${s.reposFailed.length} of ${s.targets} repos not checked)`;
  if (s.reposWithHits.length > 0) return 'HITS FOUND';
  return 'CLEAN (all targets checked, 0 hits)';
}

export function summaryLines(s) {
  return [
    `Targets     : ${s.targets}`,
    `Checked OK  : ${s.reposChecked.length}`,
    `Check failed: ${s.reposFailed.length}`,
    `With hits   : ${s.reposWithHits.length}`,
    `Files       : ${s.totalFiles}  (checked repos only)`,
    `Hits total  : ${s.totalHits}  (checked repos only)`,
    `Result      : ${verdict(s)}`,
  ];
}

export function statusLine(r) {
  if (r.error) return `  [ERR] ${r.repo}: ${r.error}`;
  const flag = r.hits.length > 0 ? '[HIT]' : '[OK ]';
  return `  ${flag} ${r.repo}: ${r.hits.length} hits / ${r.scanned} files`;
}

export function runScan(path) {
  return spawnSync('node', [SCAN_SCRIPT, ...SCAN_ARGS], {
    cwd: path, encoding: 'utf8', shell: false, timeout: 60000,
  });
}

export function sweepRepos(dirs, scan = runScan, log = (s) => process.stdout.write(s)) {
  const repos = [];
  for (const { name, path } of dirs) {
    log(`  [${name}]`.padEnd(40));
    const entry = classifyScan(name, scan(path));
    if (entry.error) log(`  ERROR: ${entry.error}\n`);
    else log(`  ${String(entry.hits.length).padStart(4)} hits   (${entry.scanned} files scanned)\n`);
    repos.push(entry);
  }
  return repos;
}

function main() {
const PARENT = process.argv[2] || process.env.SWEEP_ROOT || resolve(REPO_ROOT, '..');
const today = new Date().toISOString().slice(0, 10);
const REPORT_DIR = join(REPO_ROOT, 'docs', 'local', `sweep-report_${today}`);

console.log(`Sweep parent: ${PARENT}`);
console.log(`Scan script : ${SCAN_SCRIPT}`);
console.log(`Report dir  : ${REPORT_DIR}`);
console.log('');

if (!existsSync(PARENT)) {
  console.error(`ERROR: parent directory not found: ${PARENT}`);
  process.exit(2);
}

const dirs = readdirSync(PARENT)
  .map(name => ({ name, path: join(PARENT, name) }))
  .filter(d => {
    try { return statSync(d.path).isDirectory() && existsSync(join(d.path, '.git')); }
    catch { return false; }
  });

console.log(`Found ${dirs.length} git repos. Scanning...\n`);

const aggregate = {
  generated_at: new Date().toISOString(),
  parent_dir: PARENT,
  scan_script: SCAN_SCRIPT,
  repos: sweepRepos(dirs),
};

// === Summary ===
console.log('\n=== Summary ===');
const s = summarize(aggregate.repos);
const { reposWithHits } = s;
for (const line of summaryLines(s)) console.log(line);

if (reposWithHits.length > 0) {
  console.log('\n=== Detail (repos with hits) ===');
  for (const r of reposWithHits) {
    console.log(`\n  --- ${r.repo} (${r.hits.length} hits) ---`);
    // Group by file
    const byFile = new Map();
    for (const h of r.hits) {
      if (!byFile.has(h.file)) byFile.set(h.file, []);
      byFile.get(h.file).push(h);
    }
    for (const [file, hs] of byFile) {
      console.log(`    ${file}:`);
      for (const h of hs) {
        console.log(`      L${h.lineNumber}  '${h.matched}'  (${h.source})`);
      }
    }
  }
}

// === Write report files ===
mkdirSync(REPORT_DIR, { recursive: true });
const jsonPath = join(REPORT_DIR, 'sweep.json');
writeFileSync(jsonPath, JSON.stringify(aggregate, null, 2));

const txtLines = [];
txtLines.push(`Sweep report — ${aggregate.generated_at}`);
txtLines.push(`Parent: ${PARENT}`);
txtLines.push('');
for (const line of summaryLines(s)) txtLines.push(line);
txtLines.push('');
for (const r of aggregate.repos) txtLines.push(statusLine(r));
txtLines.push('');
for (const r of reposWithHits) {
  txtLines.push(`--- ${r.repo} ---`);
  for (const h of r.hits) {
    txtLines.push(`  ${h.file}:${h.lineNumber}  '${h.matched}'  (${h.source})`);
  }
  txtLines.push('');
}
const txtPath = join(REPORT_DIR, 'sweep.txt');
writeFileSync(txtPath, txtLines.join('\n'));

console.log(`\nReport written to:\n  ${jsonPath}\n  ${txtPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
