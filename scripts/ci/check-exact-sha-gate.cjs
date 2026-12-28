#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const SHA40 = /^[0-9a-f]{40}$/u;

function evaluateExactShaGate({ runs, expectedSha, requiredJobs, fetchJobs }) {
  if (typeof expectedSha !== 'string' || !SHA40.test(expectedSha)) {
    return { verified: false, runId: '', reason: 'invalid-sha' };
  }
  if (!Array.isArray(requiredJobs) || requiredJobs.length === 0) {
    return { verified: false, runId: '', reason: 'missing-required-jobs' };
  }
  const candidates = (Array.isArray(runs) ? runs : []).filter(
    (r) =>
      r &&
      r.head_sha === expectedSha &&
      r.status === 'completed' &&
      r.conclusion === 'success' &&
      r.id !== undefined,
  );
  for (const run of candidates) {
    let jobs;
    try {
      jobs = fetchJobs(run.id);
    } catch {
      continue;
    }
    if (!Array.isArray(jobs)) continue;
    const byName = new Map(jobs.map((j) => [j.name, j]));
    const allPassed = requiredJobs.every((name) => {
      const job = byName.get(name);
      return job && job.status === 'completed' && job.conclusion === 'success';
    });
    if (allPassed) {
      return { verified: true, runId: String(run.id), reason: 'exact-sha-verified' };
    }
  }
  return { verified: false, runId: '', reason: 'no-matching-passed-run' };
}

function queryGhJson(endpoint) {
  const out = execFileSync('gh', ['api', endpoint], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

function main(argv) {
  let repo = process.env.GITHUB_REPOSITORY || '';
  let workflow = 'quality-gate.yml';
  let sha = process.env.TARGET_SHA || process.env.GITHUB_SHA || '';
  const requiredJobs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') repo = argv[++i] || '';
    else if (argv[i] === '--workflow') workflow = argv[++i] || '';
    else if (argv[i] === '--sha') sha = argv[++i] || '';
    else if (argv[i] === '--require-job') requiredJobs.push(argv[++i] || '');
  }
  let result;
  try {
    if (!repo || !workflow || !SHA40.test(sha)) {
      result = { verified: false, runId: '', reason: 'invalid-arguments' };
    } else {
      const data = queryGhJson(
        `/repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&status=completed&per_page=10`,
      );
      result = evaluateExactShaGate({
        runs: data.workflow_runs || [],
        expectedSha: sha,
        requiredJobs,
        fetchJobs: (runId) => {
          const j = queryGhJson(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`);
          return j.jobs || [];
        },
      });
    }
  } catch (err) {
    result = {
      verified: false,
      runId: '',
      reason: `api-error:${err && err.message ? err.message.slice(0, 80) : 'unknown'}`,
    };
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `exact_sha_gate_passed=${result.verified}\nexact_sha_gate_run_id=${result.runId}\nexact_sha_gate_reason=${result.reason}\n`,
      'utf8',
    );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { evaluateExactShaGate };
