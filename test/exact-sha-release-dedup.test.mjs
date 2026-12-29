import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  evaluateExactShaGate,
  evaluateWithWait,
} = require('../scripts/ci/check-exact-sha-gate.cjs');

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

test('evaluateWithWait waits for in-progress exact-SHA run to pass and fails fast on failure or timeout', () => {
  let step = 0;
  let clock = 0;
  const resPass = evaluateWithWait({
    listRuns: () => {
      step += 1;
      return step < 3
        ? [{ id: 201, head_sha: SHA, status: 'in_progress', conclusion: null }]
        : [{ id: 201, head_sha: SHA, status: 'completed', conclusion: 'success' }];
    },
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    waitSeconds: 60,
    pollIntervalSeconds: 10,
    sleepFn: (sec) => {
      clock += sec * 1000;
    },
    nowFn: () => clock,
  });
  assert.equal(resPass.verified, true);
  assert.equal(resPass.runId, '201');
  assert.equal(resPass.reason, 'exact-sha-verified-after-wait');

  let failPolls = 0;
  let failClock = 0;
  const resFail = evaluateWithWait({
    listRuns: () => {
      failPolls += 1;
      return failPolls === 1
        ? [{ id: 202, head_sha: SHA, status: 'in_progress', conclusion: null }]
        : [{ id: 202, head_sha: SHA, status: 'completed', conclusion: 'failure' }];
    },
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => [],
    waitSeconds: 600,
    pollIntervalSeconds: 15,
    sleepFn: (sec) => {
      failClock += sec * 1000;
    },
    nowFn: () => failClock,
  });
  assert.equal(resFail.verified, false);
  assert.equal(failPolls, 2);

  let tClock = 0;
  const resTimeout = evaluateWithWait({
    listRuns: () => [{ id: 203, head_sha: SHA, status: 'queued', conclusion: null }],
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => [],
    waitSeconds: 30,
    pollIntervalSeconds: 15,
    sleepFn: (sec) => {
      tClock += sec * 1000;
    },
    nowFn: () => tClock,
  });
  assert.equal(resTimeout.verified, false);
  assert.equal(resTimeout.reason, 'wait-timeout');
});
