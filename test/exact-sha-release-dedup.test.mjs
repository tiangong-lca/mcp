import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateExactShaGate } = require('../scripts/ci/check-exact-sha-gate.cjs');

const SHA = 'a'.repeat(40);
const REQUIRED = [
  'quality-gate (ubuntu-latest / x64)',
  'quality-gate (windows-latest / x64)',
  'quality-gate (macos-latest / arm64)',
  'quality-gate (ubuntu-24.04-arm / arm64)',
];

test('evaluateExactShaGate verifies only exact-SHA runs with all required platform jobs green', () => {
  const res = evaluateExactShaGate({
    runs: [{ id: 101, head_sha: SHA, status: 'completed', conclusion: 'success' }],
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
  });
  assert.equal(res.verified, true);
  assert.equal(res.runId, '101');
});

test('evaluateExactShaGate fails closed on wrong SHA, missing platform job, non-success, or invalid SHA', () => {
  assert.equal(
    evaluateExactShaGate({
      runs: [{ id: 101, head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'success' }],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () =>
        REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    }).verified,
    false,
  );
  assert.equal(
    evaluateExactShaGate({
      runs: [{ id: 102, head_sha: SHA, status: 'completed', conclusion: 'success' }],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () =>
        REQUIRED.slice(0, 3).map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    }).verified,
    false,
  );
  assert.equal(
    evaluateExactShaGate({
      runs: [{ id: 103, head_sha: SHA, status: 'completed', conclusion: 'failure' }],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () =>
        REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    }).verified,
    false,
  );
  assert.equal(
    evaluateExactShaGate({
      runs: [],
      expectedSha: 'not-a-sha',
      requiredJobs: REQUIRED,
      fetchJobs: () => [],
    }).verified,
    false,
  );
});
