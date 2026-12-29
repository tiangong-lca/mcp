#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const SHA40 = /^[0-9a-f]{40}$/u;
const ACTIVE_STATUSES = new Set(['queued', 'in_progress', 'pending', 'waiting', 'requested']);
const DEFAULT_API_TIMEOUT_MS = 30_000;

function sleepSync(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortRunsNewestFirst(runs) {
  return [...runs].sort((a, b) => {
    const numDiff = (Number(b.run_number) || 0) - (Number(a.run_number) || 0);
    if (numDiff !== 0) return numDiff;
    const tsDiff = parseTimestamp(b.created_at) - parseTimestamp(a.created_at);
    if (tsDiff !== 0) return tsDiff;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
}

function evaluateExactShaGate({
  runs,
  expectedSha,
  requiredJobs,
  fetchJobs,
  expectedEvent = 'push',
  expectedBranch = 'main',
}) {
  if (typeof expectedSha !== 'string' || !SHA40.test(expectedSha)) {
    return { verified: false, status: 'invalid', runId: '', attempt: '', reason: 'invalid-sha' };
  }
  if (!Array.isArray(requiredJobs) || requiredJobs.length === 0) {
    return {
      verified: false,
      status: 'invalid',
      runId: '',
      attempt: '',
      reason: 'missing-required-jobs',
    };
  }
  const allowedEvents = expectedEvent
    ? new Set(
        String(expectedEvent)
          .split(',')
          .map((e) => e.trim())
          .filter(Boolean),
      )
    : null;
  const matching = (Array.isArray(runs) ? runs : []).filter((r) => {
    if (!r || r.head_sha !== expectedSha || r.id === undefined || r.id === null) return false;
    if (allowedEvents && !allowedEvents.has(String(r.event || ''))) return false;
    if (expectedBranch && String(r.head_branch || '') !== expectedBranch) return false;
    return true;
  });

  if (matching.length === 0) {
    return { verified: false, status: 'absent', runId: '', attempt: '', reason: 'no-matching-run' };
  }

  // Latest-run-wins: an older green run must never mask a newer failed or in-flight trusted run.
  const latest = sortRunsNewestFirst(matching)[0];
  const runId = String(latest.id);
  const attempt = String(latest.run_attempt || 1);

  if (ACTIVE_STATUSES.has(String(latest.status || ''))) {
    return {
      verified: false,
      status: 'in_flight',
      runId,
      attempt,
      reason: 'latest-run-in-flight',
    };
  }
  if (latest.status !== 'completed' || latest.conclusion !== 'success') {
    return {
      verified: false,
      status: 'failed',
      runId,
      attempt,
      reason: `latest-run-failed:${String(latest.conclusion || latest.status || 'unknown')}`,
    };
  }

  let jobs;
  try {
    jobs = fetchJobs(latest.id, latest.run_attempt);
  } catch (err) {
    return {
      verified: false,
      status: 'api_error',
      runId,
      attempt,
      reason: `jobs-fetch-error:${err && err.message ? err.message.slice(0, 80) : 'unknown'}`,
    };
  }
  if (!Array.isArray(jobs)) {
    return {
      verified: false,
      status: 'api_error',
      runId,
      attempt,
      reason: 'jobs-invalid-response',
    };
  }

  const byName = new Map(jobs.filter((j) => j && j.name).map((j) => [j.name, j]));
  const allPassed = requiredJobs.every((name) => {
    const job = byName.get(name);
    return job && job.status === 'completed' && job.conclusion === 'success';
  });
  if (!allPassed) {
    return {
      verified: false,
      status: 'failed',
      runId,
      attempt,
      reason: 'required-jobs-incomplete',
    };
  }
  return {
    verified: true,
    status: 'verified',
    runId,
    attempt,
    reason: 'exact-sha-verified',
  };
}

function evaluateWithWait({
  listRuns,
  expectedSha,
  requiredJobs,
  fetchJobs,
  expectedEvent = 'push',
  expectedBranch = 'main',
  waitSeconds = 0,
  pollIntervalSeconds = 15,
  visibilityGracePolls = 2,
  sleepFn = sleepSync,
  nowFn = () => Date.now(),
}) {
  if (typeof expectedSha !== 'string' || !SHA40.test(expectedSha)) {
    return { verified: false, status: 'invalid', runId: '', attempt: '', reason: 'invalid-sha' };
  }
  if (!Array.isArray(requiredJobs) || requiredJobs.length === 0) {
    return {
      verified: false,
      status: 'invalid',
      runId: '',
      attempt: '',
      reason: 'missing-required-jobs',
    };
  }
  const maxWaitMs = Math.max(0, Number(waitSeconds) || 0) * 1000;
  const pollSec = Math.max(1, Number(pollIntervalSeconds) || 15);
  const startMs = nowFn();
  let waited = false;
  let absentPolls = 0;

  while (true) {
    let runs;
    try {
      runs = listRuns();
    } catch (err) {
      return {
        verified: false,
        status: 'api_error',
        runId: '',
        attempt: '',
        reason: `runs-fetch-error:${err && err.message ? err.message.slice(0, 80) : 'unknown'}`,
      };
    }

    const res = evaluateExactShaGate({
      runs,
      expectedSha,
      requiredJobs,
      fetchJobs,
      expectedEvent,
      expectedBranch,
    });

    if (res.status === 'verified') {
      return waited ? { ...res, reason: 'exact-sha-verified-after-wait' } : res;
    }
    if (res.status === 'failed' || res.status === 'api_error' || res.status === 'invalid') {
      return res;
    }

    const elapsedMs = nowFn() - startMs;
    if (res.status === 'absent') {
      absentPolls += 1;
      if (maxWaitMs <= 0 || absentPolls > visibilityGracePolls || elapsedMs >= maxWaitMs) {
        return res;
      }
      const remainingSec = Math.max(0.001, (maxWaitMs - elapsedMs) / 1000);
      sleepFn(Math.min(pollSec, remainingSec));
      waited = true;
      continue;
    }

    if (maxWaitMs <= 0 || elapsedMs >= maxWaitMs) {
      return {
        verified: false,
        status: 'timeout',
        runId: res.runId,
        attempt: res.attempt,
        reason: maxWaitMs > 0 ? 'wait-timeout' : 'in-flight-no-wait',
      };
    }
    const remainingSec = Math.max(0.001, (maxWaitMs - elapsedMs) / 1000);
    sleepFn(Math.min(pollSec, remainingSec));
    waited = true;
  }
}

function shouldBlockRelease(
  result,
  {
    failOnFailedGate = false,
    failOnApiError = false,
    failOnTimeout = false,
    failOnAbsent = false,
  } = {},
) {
  return Boolean(
    result.status === 'invalid' ||
    (failOnFailedGate && result.status === 'failed') ||
    (failOnApiError && result.status === 'api_error') ||
    (failOnTimeout && result.status === 'timeout') ||
    (failOnAbsent && result.status === 'absent'),
  );
}

function queryGhPaginated(endpoint, field, timeoutMs = DEFAULT_API_TIMEOUT_MS) {
  if (timeoutMs <= 0) {
    throw new Error('api-budget-exhausted');
  }
  const effectiveTimeout = Math.max(1_000, Math.min(DEFAULT_API_TIMEOUT_MS, timeoutMs));
  const out = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: effectiveTimeout,
  });
  const parsed = JSON.parse(out);
  if (Array.isArray(parsed)) {
    const items = [];
    for (const page of parsed) {
      if (page && Array.isArray(page[field])) {
        items.push(...page[field]);
      }
    }
    return items;
  }
  return parsed && Array.isArray(parsed[field]) ? parsed[field] : [];
}

function main(argv) {
  let repo = process.env.GITHUB_REPOSITORY || '';
  let workflow = 'quality-gate.yml';
  let sha = process.env.TARGET_SHA || process.env.GITHUB_SHA || '';
  let expectedEvent = 'push';
  let expectedBranch = 'main';
  let waitSeconds = 0;
  let pollIntervalSeconds = 15;
  let failOnFailedGate = false;
  let failOnApiError = false;
  let failOnTimeout = false;
  let failOnAbsent = false;
  const requiredJobs = [];

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') repo = argv[++i] || '';
    else if (argv[i] === '--workflow') workflow = argv[++i] || '';
    else if (argv[i] === '--sha') sha = argv[++i] || '';
    else if (argv[i] === '--event') expectedEvent = argv[++i] ?? '';
    else if (argv[i] === '--branch') expectedBranch = argv[++i] ?? '';
    else if (argv[i] === '--require-job') requiredJobs.push(argv[++i] || '');
    else if (argv[i] === '--wait-seconds') waitSeconds = Number(argv[++i] || '0') || 0;
    else if (argv[i] === '--poll-interval') pollIntervalSeconds = Number(argv[++i] || '15') || 15;
    else if (argv[i] === '--fail-on-failed-gate') failOnFailedGate = true;
    else if (argv[i] === '--fail-on-api-error') failOnApiError = true;
    else if (argv[i] === '--fail-on-timeout') failOnTimeout = true;
    else if (argv[i] === '--fail-on-absent') failOnAbsent = true;
  }

  const deadlineMs = Date.now() + Math.max(DEFAULT_API_TIMEOUT_MS, waitSeconds * 1000);
  const remainingTimeoutMs = () => deadlineMs - Date.now();

  let result;
  try {
    if (!repo || !workflow || !SHA40.test(sha)) {
      result = {
        verified: false,
        status: 'invalid',
        runId: '',
        attempt: '',
        reason: 'invalid-arguments',
      };
    } else {
      result = evaluateWithWait({
        listRuns: () =>
          queryGhPaginated(
            `/repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=100`,
            'workflow_runs',
            remainingTimeoutMs(),
          ),
        expectedSha: sha,
        requiredJobs,
        expectedEvent,
        expectedBranch,
        fetchJobs: (runId, attempt) => {
          const path = attempt
            ? `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
            : `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`;
          return queryGhPaginated(path, 'jobs', remainingTimeoutMs());
        },
        waitSeconds,
        pollIntervalSeconds,
      });
    }
  } catch (err) {
    result = {
      verified: false,
      status: 'api_error',
      runId: '',
      attempt: '',
      reason: `api-error:${err && err.message ? err.message.slice(0, 80) : 'unknown'}`,
    };
  }

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `exact_sha_gate_passed=${result.verified}`,
        `exact_sha_gate_status=${result.status}`,
        `exact_sha_gate_run_id=${result.runId}`,
        `exact_sha_gate_attempt=${result.attempt || ''}`,
        `exact_sha_gate_reason=${result.reason}`,
      ].join('\n') + '\n',
      'utf8',
    );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);

  if (
    shouldBlockRelease(result, { failOnFailedGate, failOnApiError, failOnTimeout, failOnAbsent })
  ) {
    process.stderr.write(
      `::error::Exact-SHA quality gate check blocked release (status=${result.status}, run_id=${result.runId || 'none'}, reason=${result.reason}).\n`,
    );
    return 1;
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { evaluateExactShaGate, evaluateWithWait, shouldBlockRelease, main };
