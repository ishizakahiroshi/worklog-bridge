// Synthetic regression tests for scripts/sweep.mjs classification and summary.
// No real repos are scanned: the directory list and the child-process results
// are dummies. Run: node --test scripts/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sweepRepos, summarize, summaryLines, statusLine, verdict } from './sweep.mjs';

const DUMMY_VALUE = 'DUMMY-NEEDLE-VALUE';
const quiet = () => {};

function okJson(hits, scanned = 3) {
  return JSON.stringify({ mode: 'all-tracked', scanned, hits, warnings: [] });
}
const dummyHit = { file: 'a.txt', lineNumber: 1, matched: DUMMY_VALUE, source: 'dummy', kind: 'watchlist' };

function run(responses) {
  const dirs = Object.keys(responses).map(name => ({ name, path: name }));
  const repos = sweepRepos(dirs, path => responses[path], quiet);
  const s = summarize(repos);
  return { repos, s, lines: summaryLines(s).join('\n'), status: repos.map(statusLine).join('\n') };
}

function assertNoValue(out) {
  assert.ok(!out.lines.includes(DUMMY_VALUE), 'summary must not contain matched value');
  assert.ok(!out.status.includes(DUMMY_VALUE), 'status lines must not contain matched value');
}

test('normal, zero hits', () => {
  const out = run({ 'repo-a': { status: 0, stdout: okJson([]), stderr: '' } });
  assert.equal(out.s.targets, 1);
  assert.equal(out.s.reposChecked.length, 1);
  assert.equal(out.s.reposFailed.length, 0);
  assert.equal(out.s.reposWithHits.length, 0);
  assert.match(out.status, /\[OK \] repo-a: 0 hits/);
  assert.match(verdict(out.s), /^CLEAN/);
});

test('normal, with hits', () => {
  const out = run({ 'repo-a': { status: 0, stdout: okJson([dummyHit]), stderr: '' } });
  assert.equal(out.s.reposChecked.length, 1);
  assert.equal(out.s.reposWithHits.length, 1);
  assert.equal(out.s.totalHits, 1);
  assert.match(out.status, /\[HIT\] repo-a: 1 hits/);
  assert.equal(verdict(out.s), 'HITS FOUND');
  assertNoValue(out);
});

test('read failure (spawn error, usage error, broken JSON) is a check failure', () => {
  const out = run({
    'repo-a': { error: new Error('spawnSync node ETIMEDOUT'), status: null, stdout: '', stderr: '' },
    'repo-b': { status: 2, stdout: '', stderr: 'usage error' },
    'repo-c': { status: 0, stdout: 'not json', stderr: '' },
    'repo-d': { status: 0, stdout: okJson([]), stderr: '' },
  });
  assert.equal(out.s.targets, 4);
  assert.equal(out.s.reposChecked.length, 1);
  assert.equal(out.s.reposFailed.length, 3);
  assert.equal(out.s.totalHits, 0);
  assert.match(out.lines, /Check failed: 3/);
  assert.match(verdict(out.s), /^INCOMPLETE \(3 of 4/);
  assert.doesNotMatch(out.status, /\[OK \] repo-[abc]/);
});

test('unexpected exit code with JSON stdout is not [OK]', () => {
  const out = run({
    'repo-a': { status: 1, stdout: okJson([dummyHit]), stderr: '' },
    'repo-b': { status: null, signal: 'SIGKILL', stdout: okJson([]), stderr: '' },
    'repo-c': { status: 3, stdout: okJson([]), stderr: '' },
  });
  assert.equal(out.s.reposChecked.length, 0);
  assert.equal(out.s.reposFailed.length, 3);
  assert.equal(out.s.reposWithHits.length, 0);
  assert.match(out.status, /\[ERR\] repo-a: unexpected exit 1/);
  assert.match(out.status, /\[ERR\] repo-b: unexpected signal SIGKILL/);
  assert.match(out.status, /\[ERR\] repo-c: unexpected exit 3/);
  assert.doesNotMatch(out.status, /\[OK \]|\[HIT\]/);
  assert.match(verdict(out.s), /^INCOMPLETE/);
  assertNoValue(out);
});

test('no targets is distinguished from zero hits', () => {
  const out = run({});
  assert.equal(out.s.targets, 0);
  assert.match(out.lines, /Targets {5}: 0/);
  assert.match(verdict(out.s), /^NO TARGETS/);
  assert.notEqual(verdict(out.s), verdict(run({ 'repo-a': { status: 0, stdout: okJson([]), stderr: '' } }).s));
});
