import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  evaluateExactShaGate,
  evaluateWithWait,
  shouldBlockRelease,
} = require('../scripts/ci/check-exact-sha-gate.cjs');

const SHA = 'a'.repeat(40);
const REQUIRED = [
  'quality-gate (ubuntu-latest / x64)',
  'quality-gate (windows-latest / x64)',
  'quality-gate (macos-latest / arm64)',
  'quality-gate (ubuntu-24.04-arm / arm64)',
];

const mkRun = (overrides = {}) => ({
  id: 101,
  run_number: 10,
  run_attempt: 1,
  head_sha: SHA,
  event: 'push',
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-12-30T00:00:00Z',
  ...overrides,
});

test('evaluateExactShaGate verifies only trusted push:main exact-SHA latest run with all jobs green', () => {
  let fetchedAttempt = null;
  const res = evaluateExactShaGate({
    runs: [mkRun({ id: 101, run_attempt: 2 })],
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: (_id, attempt) => {
      fetchedAttempt = attempt;
      return REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' }));
    },
  });
  assert.equal(res.verified, true);
  assert.equal(res.status, 'verified');
  assert.equal(res.runId, '101');
  assert.equal(res.attempt, '2');
  assert.equal(fetchedAttempt, 2);
});

test('evaluateExactShaGate rejects older green run when newer trusted run failed or is in-flight', () => {
  const olderGreenNewerFailed = evaluateExactShaGate({
    runs: [
      mkRun({ id: 101, run_number: 10, status: 'completed', conclusion: 'success' }),
      mkRun({ id: 102, run_number: 11, status: 'completed', conclusion: 'failure' }),
    ],
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
  });
  assert.equal(olderGreenNewerFailed.verified, false);
  assert.equal(olderGreenNewerFailed.status, 'failed');
  assert.equal(olderGreenNewerFailed.runId, '102');

  const olderGreenNewerInFlight = evaluateExactShaGate({
    runs: [
      mkRun({ id: 101, run_number: 10, status: 'completed', conclusion: 'success' }),
      mkRun({ id: 103, run_number: 12, status: 'in_progress', conclusion: null }),
    ],
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
  });
  assert.equal(olderGreenNewerInFlight.verified, false);
  assert.equal(olderGreenNewerInFlight.status, 'in_flight');
  assert.equal(olderGreenNewerInFlight.runId, '103');
});

test('evaluateExactShaGate rejects PR events, non-main branches, wrong SHA, missing jobs, and API errors', () => {
  assert.equal(
    evaluateExactShaGate({
      runs: [mkRun({ id: 110, event: 'pull_request', head_branch: 'feat/test' })],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () =>
        REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    }).status,
    'absent',
  );
  assert.equal(
    evaluateExactShaGate({
      runs: [mkRun({ id: 111, event: 'push', head_branch: 'dev' })],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () =>
        REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    }).status,
    'absent',
  );
  assert.equal(
    evaluateExactShaGate({
      runs: [mkRun({ id: 102 })],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () =>
        REQUIRED.slice(0, 3).map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    }).status,
    'failed',
  );
  assert.equal(
    evaluateExactShaGate({
      runs: [mkRun({ id: 104 })],
      expectedSha: SHA,
      requiredJobs: REQUIRED,
      fetchJobs: () => {
        throw new Error('502');
      },
    }).status,
    'api_error',
  );
});

test('evaluateWithWait handles visibility grace, fails fast, and publish.yml blocks release on failed/error/timeout', () => {
  let visStep = 0;
  let visClock = 0;
  const resVis = evaluateWithWait({
    listRuns: () => {
      visStep += 1;
      if (visStep === 1) return [];
      if (visStep === 2) return [mkRun({ id: 201, status: 'in_progress', conclusion: null })];
      return [mkRun({ id: 201, status: 'completed', conclusion: 'success' })];
    },
    expectedSha: SHA,
    requiredJobs: REQUIRED,
    fetchJobs: () => REQUIRED.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    waitSeconds: 60,
    pollIntervalSeconds: 10,
    sleepFn: (sec) => {
      visClock += sec * 1000;
    },
    nowFn: () => visClock,
  });
  assert.equal(resVis.verified, true);
  assert.equal(resVis.status, 'verified');

  assert.equal(shouldBlockRelease({ status: 'failed' }, { failOnFailedGate: true }), true);
  assert.equal(shouldBlockRelease({ status: 'api_error' }, { failOnApiError: true }), true);
  assert.equal(shouldBlockRelease({ status: 'timeout' }, { failOnTimeout: true }), true);
  assert.equal(shouldBlockRelease({ status: 'invalid' }, {}), true);
  assert.equal(shouldBlockRelease({ status: 'absent' }, { failOnAbsent: true }), true);
  assert.equal(
    shouldBlockRelease(
      { status: 'absent' },
      { failOnFailedGate: true, failOnApiError: true, failOnTimeout: true },
    ),
    false,
  );

  const publishYml = readFileSync(
    new URL('../.github/workflows/publish.yml', import.meta.url),
    'utf8',
  );
  assert.match(publishYml, /--event push/u);
  assert.match(publishYml, /--branch main/u);
  assert.match(publishYml, /--fail-on-failed-gate/u);
  assert.match(publishYml, /--fail-on-api-error/u);
  assert.match(publishYml, /--fail-on-timeout/u);
  assert.match(publishYml, /--fail-on-absent/u);
  assert.doesNotMatch(publishYml, /pnpm run prepush:gate/u);
  assert.match(publishYml, /^permissions:\n  contents: read\n/mu);
  assert.match(publishYml, /tag-release:/u);
});
