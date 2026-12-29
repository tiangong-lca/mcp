import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('../scripts/ci/release-context.sh', import.meta.url));
const createTagScriptPath = fileURLToPath(
  new URL('../scripts/ci/create-release-tag.sh', import.meta.url),
);

const CANONICAL = 'tiangong-lca/mcp';
const CANONICAL_ID = '958965033';
const CANONICAL_OWNER_ID = '327771381';
const PREVIOUS_OWNER = 'linancn/tiangong-lca-mcp';
const FORK = 'some-fork/tiangong-lca-mcp';

const bashProbe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
const bashAvailable = bashProbe.status === 0;

let fixtureRoot;

before(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'mcp-release-context-'));
});

after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

function revExists(cwd, ref) {
  const result = spawnSync('git', ['rev-parse', '--verify', ref], { cwd, encoding: 'utf8' });
  return result.status === 0;
}

function createFixture({ baseVersion, headVersion }) {
  const name = `repo-${Math.random().toString(16).slice(2)}`;
  const origin = join(fixtureRoot, `${name}-origin.git`);
  const work = join(fixtureRoot, name);
  git(fixtureRoot, 'init', '--bare', origin);
  git(fixtureRoot, 'init', '-b', 'main', work);
  git(work, 'config', 'user.email', 'release-context@example.invalid');
  git(work, 'config', 'user.name', 'release-context test');
  git(work, 'config', 'commit.gpgsign', 'false');
  git(work, 'config', 'tag.gpgsign', 'false');
  git(work, 'remote', 'add', 'origin', origin);

  const packageJson = (version) =>
    JSON.stringify({ name: '@tiangong-lca/mcp-server', version }, null, 2) + '\n';
  writeFileSync(join(work, 'package.json'), packageJson(baseVersion));
  git(work, 'add', 'package.json');
  git(work, 'commit', '-m', `base ${baseVersion}`);
  const beforeSha = git(work, 'rev-parse', 'HEAD');
  if (headVersion !== baseVersion) {
    writeFileSync(join(work, 'package.json'), packageJson(headVersion));
    git(work, 'add', 'package.json');
    git(work, 'commit', '-m', `bump ${headVersion}`);
  }
  const headSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', 'origin', 'main');
  return { origin, work, beforeSha, headSha, headVersion };
}

function runReleaseContext(
  fixture,
  {
    repository,
    repositoryId = CANONICAL_ID,
    ownerId = CANONICAL_OWNER_ID,
    ref = 'refs/heads/main',
    refName = 'main',
    eventName = 'push',
    requestedTag = '',
    eventCommitSha = fixture.headSha,
    eventWorkflowSha = fixture.headSha,
  } = {},
) {
  const outputPath = join(fixtureRoot, `output-${Math.random().toString(16).slice(2)}`);
  const summaryPath = join(fixtureRoot, `summary-${Math.random().toString(16).slice(2)}`);
  const result = spawnSync('bash', [scriptPath], {
    cwd: fixture.work,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: repository,
      EVENT_REPOSITORY_ID: repositoryId,
      EVENT_REPOSITORY_OWNER_ID: ownerId,
      EVENT_COMMIT_SHA: eventCommitSha,
      EVENT_WORKFLOW_SHA: eventWorkflowSha,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_REF: ref,
      GITHUB_REF_NAME: refName,
      GITHUB_SHA: fixture.headSha,
      PUSH_BEFORE_SHA: fixture.beforeSha,
      REQUESTED_TAG_NAME: requestedTag,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    },
  });
  const outputs = {};
  if (result.status === 0) {
    const content = readFileSync(outputPath, 'utf8');
    assert.notEqual(content.trim(), '', 'A successful release guard must write its decision.');
    for (const line of content.split('\n')) {
      const match = /^([^=]+)=(.*)$/u.exec(line);
      if (match) outputs[match[1]] = match[2];
    }
  }
  return { result, outputs };
}

function runCreateTag(fixture, { repository = CANONICAL, tagName, releaseHead = fixture.headSha }) {
  const outputPath = join(fixtureRoot, `tag-out-${Math.random().toString(16).slice(2)}`);
  const summaryPath = join(fixtureRoot, `tag-sum-${Math.random().toString(16).slice(2)}`);
  const result = spawnSync('bash', [createTagScriptPath], {
    cwd: fixture.work,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: repository,
      EVENT_REPOSITORY_ID: CANONICAL_ID,
      EVENT_REPOSITORY_OWNER_ID: CANONICAL_OWNER_ID,
      TAG_NAME: tagName,
      RELEASE_HEAD: releaseHead,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    },
  });
  const outputs = {};
  if (result.status === 0) {
    for (const line of readFileSync(outputPath, 'utf8').split('\n')) {
      const match = /^([^=]+)=(.*)$/u.exec(line);
      if (match) outputs[match[1]] = match[2];
    }
  }
  return { result, outputs };
}

describe(
  'release-context canonical guard and post-gate tagging (executed against real git fixtures)',
  { skip: !bashAvailable && 'bash is unavailable on this platform' },
  () => {
    it('defers tag creation during release-context and creates the tag only via post-gate create-release-tag.sh', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.1' });
      const { result, outputs } = runReleaseContext(fixture, { repository: CANONICAL });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(outputs.should_release, 'true');
      assert.equal(outputs.needs_tag, 'true');
      assert.equal(outputs.tag_created, 'false');
      assert.equal(outputs.tag_name, 'v0.2.1');
      assert.equal(outputs.release_head, fixture.headSha);
      // Tag must NOT exist on origin before quality and release gates pass
      assert.equal(revExists(fixture.origin, 'refs/tags/v0.2.1'), false);

      // Post-gate tag creation succeeds and is idempotent
      const tagRes = runCreateTag(fixture, { tagName: 'v0.2.1' });
      assert.equal(tagRes.result.status, 0, tagRes.result.stderr);
      assert.equal(tagRes.outputs.tag_created, 'true');
      assert.equal(git(fixture.origin, 'rev-parse', 'refs/tags/v0.2.1'), fixture.headSha);

      const secondTag = runCreateTag(fixture, { tagName: 'v0.2.1' });
      assert.equal(secondTag.result.status, 0, secondTag.result.stderr);
      assert.equal(secondTag.outputs.tag_created, 'false');
    });

    it('keeps unchanged-version main pushes on the no-release path', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.0' });
      const { result, outputs } = runReleaseContext(fixture, { repository: CANONICAL });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(outputs.should_release, 'false');
      assert.equal(outputs.needs_tag, 'false');
      assert.equal(outputs.tag_created, 'false');
      assert.equal(revExists(fixture.origin, 'refs/tags/v0.2.0'), false);
    });

    it('does not republish an existing version after a metadata-only main commit', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.0' });
      git(fixture.work, 'tag', 'v0.2.0', fixture.headSha);
      git(fixture.work, 'push', 'origin', 'refs/tags/v0.2.0');
      writeFileSync(join(fixture.work, 'metadata.txt'), 'canonical repository update');
      git(fixture.work, 'add', 'metadata.txt');
      git(fixture.work, 'commit', '-m', 'metadata only');
      fixture.beforeSha = fixture.headSha;
      fixture.headSha = git(fixture.work, 'rev-parse', 'HEAD');
      git(fixture.work, 'push', 'origin', 'main');
      const { result, outputs } = runReleaseContext(fixture, { repository: CANONICAL });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(outputs.should_release, 'false');
      assert.equal(outputs.needs_tag, 'false');
      assert.equal(git(fixture.origin, 'rev-parse', 'refs/tags/v0.2.0'), fixture.beforeSha);
    });

    it('refuses to publish a matching release tag outside main ancestry', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.1' });
      git(fixture.work, 'checkout', '-b', 'off-main');
      writeFileSync(join(fixture.work, 'off-main.txt'), 'not promoted');
      git(fixture.work, 'add', 'off-main.txt');
      git(fixture.work, 'commit', '-m', 'off main');
      git(fixture.work, 'tag', 'v0.2.1');
      git(fixture.work, 'push', 'origin', 'refs/tags/v0.2.1');
      const tagSha = git(fixture.work, 'rev-parse', 'HEAD');
      const { result, outputs } = runReleaseContext(fixture, {
        repository: CANONICAL,
        ref: 'refs/tags/v0.2.1',
        refName: 'v0.2.1',
        eventCommitSha: tagSha,
        eventWorkflowSha: tagSha,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(outputs.should_release, 'false');
    });

    it('requires tag-ref and workflow/event SHA binding for manual workflow_dispatch recovery', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.1' });
      git(fixture.work, 'tag', 'v0.2.1', fixture.headSha);
      git(fixture.work, 'push', 'origin', 'refs/tags/v0.2.1');

      // Dispatched from main ref instead of tag ref -> rejected
      const badRef = runReleaseContext(fixture, {
        repository: CANONICAL,
        eventName: 'workflow_dispatch',
        ref: 'refs/heads/main',
        requestedTag: 'v0.2.1',
      });
      assert.notEqual(badRef.result.status, 0);

      // Dispatched with mismatched workflow SHA -> rejected
      const badWorkflow = runReleaseContext(fixture, {
        repository: CANONICAL,
        eventName: 'workflow_dispatch',
        ref: 'refs/tags/v0.2.1',
        refName: 'v0.2.1',
        requestedTag: 'v0.2.1',
        eventWorkflowSha: fixture.beforeSha,
      });
      assert.notEqual(badWorkflow.result.status, 0);

      // Dispatched at exact tag ref with matching event and workflow SHA -> succeeds
      const ok = runReleaseContext(fixture, {
        repository: CANONICAL,
        eventName: 'workflow_dispatch',
        ref: 'refs/tags/v0.2.1',
        refName: 'v0.2.1',
        requestedTag: 'v0.2.1',
      });
      assert.equal(ok.result.status, 0, ok.result.stderr);
      assert.equal(ok.outputs.should_release, 'true');
      assert.equal(ok.outputs.needs_tag, 'false');
    });

    it('rejects a manual tag that does not match its package version', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.1' });
      git(fixture.work, 'tag', 'v9.9.9', fixture.headSha);
      git(fixture.work, 'push', 'origin', 'refs/tags/v9.9.9');
      const { result } = runReleaseContext(fixture, {
        repository: CANONICAL,
        eventName: 'workflow_dispatch',
        ref: 'refs/tags/v9.9.9',
        refName: 'v9.9.9',
        requestedTag: 'v9.9.9',
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stdout, /does not match package.json version/);
    });

    it('rejects non-canonical repository name, repo id, or owner id', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.1' });
      for (const opts of [
        { repository: PREVIOUS_OWNER },
        { repository: FORK },
        { repository: CANONICAL, repositoryId: '111111111' },
        { repository: CANONICAL, ownerId: '222222222' },
      ]) {
        const { result, outputs } = runReleaseContext(fixture, opts);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(outputs.should_release, 'false');
        assert.equal(outputs.needs_tag, 'false');
        assert.equal(revExists(fixture.origin, 'refs/tags/v0.2.1'), false);
      }
    });

    it('still releases existing matching v* tags pushed to the canonical repository', () => {
      const fixture = createFixture({ baseVersion: '0.2.0', headVersion: '0.2.1' });
      git(fixture.work, 'tag', 'v0.2.1', fixture.headSha);
      git(fixture.work, 'push', 'origin', 'refs/tags/v0.2.1');
      const { result, outputs } = runReleaseContext(fixture, {
        repository: CANONICAL,
        ref: 'refs/tags/v0.2.1',
        refName: 'v0.2.1',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(outputs.should_release, 'true');
      assert.equal(outputs.needs_tag, 'false');
      assert.equal(outputs.tag_name, 'v0.2.1');
    });
  },
);
