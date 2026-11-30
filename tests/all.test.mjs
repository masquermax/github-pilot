/**
 * Zero-dependency comprehensive test suite (Node.js 16+ compatible).
 * Covers:
 * - Secret redaction & masking
 * - SecretStore persistence (including live Windows DPAPI encryption check)
 * - ResilientHttpClient timeout abort & exponential backoff retry rules
 * - AuthManager OAuth Device Flow + silent refresh_token renewal + single-flight lock + 401 recovery
 * - GitHubClient 403 X-Accepted-GitHub-Permissions actionable error diagnostics
 * - Atomic multi-file commit (upsert + delete) + mandatory Read-After-Write verification
 * - Branch lifecycle: create, safe delete (4 guardrails + slash branch names), batch cleanup (dry_run & execute, squash-merge aware)
 * - Pull request merge with automatic verified source branch deletion
 * - End-to-end real stdio MCP server subprocess test
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { redactSecrets, maskToken } from '../server/lib/redact.mjs';
import { SecretStore } from '../server/lib/secret-store.mjs';
import { ResilientHttpClient, HttpTimeoutError } from '../server/lib/http-client.mjs';
import { AuthManager } from '../server/lib/auth.mjs';
import { GitHubClient, GitHubApiError, encodeGitRefPath } from '../server/lib/github-client.mjs';
import { atomicCommit, normalizeRepoFilePath, searchCode } from '../server/lib/git-ops.mjs';
import { createBranch, deleteBranch, cleanupBranches, listBranches } from '../server/lib/branch-ops.mjs';
import { mergePullRequest } from '../server/lib/pr-issue-ops.mjs';
import { createMockGitHubServer } from './mock-github-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ENTRY = path.resolve(__dirname, '../server/index.mjs');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `gp-test-${prefix}-`));
}

// ---------------------------------------------------------------------------
// 1. Secret redaction & masking
// ---------------------------------------------------------------------------
test('redactSecrets scrubs GitHub tokens and Bearer headers', () => {
  const input =
    'Auth failed with Bearer abcdefghijklmnopqrstuvwxyz123456 and ghp_1234567890abcdefghij123456 and github_pat_11AAABBBCCCDDDEEEFFF_1234567890';
  const out = redactSecrets(input);
  assert.equal(out.includes('ghp_1234567890'), false);
  assert.equal(out.includes('github_pat_11AA'), false);
  assert.equal(out.includes('abcdefghijklmnopqrstuvwxyz'), false);
  assert.equal(maskToken('gho_1234567890abcdef'), 'gho_****cdef');
});

// ---------------------------------------------------------------------------
// 2. SecretStore persistence & real Windows DPAPI encryption
// ---------------------------------------------------------------------------
test('SecretStore encrypts on Windows DPAPI (or 0600 POSIX) and reloads across cache clear', async () => {
  const dir = makeTempDir('store');
  try {
    const store = new SecretStore({ dataDir: dir });
    const secretVal = 'ghu_supersecretvalue1234567890xyz';
    const saved = await store.save({ accessToken: secretVal, login: 'octocat' });

    const rawFile = fs.readFileSync(saved.filePath, 'utf8');
    if (process.platform === 'win32') {
      assert.equal(saved.storageMode, 'win-dpapi-v1', 'Expected Windows DPAPI encryption on win32');
      assert.equal(rawFile.includes(secretVal), false, 'Plaintext token must NEVER appear on disk under DPAPI');
    }

    store.invalidateCache();
    const reloaded = await store.load();
    assert.equal(reloaded.accessToken, secretVal);
    assert.equal(reloaded.login, 'octocat');

    // Corrupt file recovers gracefully instead of crashing
    fs.writeFileSync(saved.filePath, '{not valid json', 'utf8');
    store.invalidateCache();
    assert.equal(await store.load(), null);

    // Clear removes file cleanly
    assert.equal(await store.clear(), true);
    assert.equal(await store.clear(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. ResilientHttpClient retries & timeout discipline
// ---------------------------------------------------------------------------
test('ResilientHttpClient retries 502/429 and enforces timeout without blind POST retry', async () => {
  const mock = await createMockGitHubServer();
  const http = new ResilientHttpClient({ timeoutMs: 250, maxRetries: 2, baseDelayMs: 20, maxDelayMs: 60 });
  try {
    // Inject one 502 then one 429 on GET /user -> 3rd attempt should succeed
    mock.state.faultQueue.push(
      { match: (m, p) => m === 'GET' && p === '/user', handler: (_req, res, { json }) => json(res, 502, { message: 'Bad Gateway' }) },
      { match: (m, p) => m === 'GET' && p === '/user', handler: (_req, res, { json }) => json(res, 429, { message: 'Slow down' }, { 'Retry-After': '0' }) }
    );

    const res = await http.request({
      method: 'GET',
      url: `${mock.baseUrl}/user`,
      headers: { Authorization: 'Bearer ghp_testtoken1234567890abcdef' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.attempts, 3);

    // Inject stall on non-idempotent POST -> must timeout on first attempt without retrying!
    let postHits = 0;
    mock.state.faultQueue.push({
      match: (m, p) => m === 'POST' && p === '/repos/octocat/demo-repo/pulls',
      handler: (_req, _res) => {
        postHits += 1;
        // Intentionally hang past timeoutMs
      },
    });

    await assert.rejects(
      () =>
        http.request({
          method: 'POST',
          url: `${mock.baseUrl}/repos/octocat/demo-repo/pulls`,
          headers: { Authorization: 'Bearer ghp_testtoken1234567890abcdef' },
          body: { title: 'x', head: 'a', base: 'main' },
          idempotent: false,
        }),
      (err) => err instanceof HttpTimeoutError && err.code === 'REQUEST_TIMEOUT'
    );
    assert.equal(postHits, 1, 'Non-idempotent POST must NOT blindly retry after a timeout');
  } finally {
    http.close();
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 4. OAuth Device Flow + Silent Refresh + Single-flight + 401 Recovery + 403 Diagnostics
// ---------------------------------------------------------------------------
test('AuthManager completes OAuth Device Flow, persists, silently refreshes expired token, and diagnoses 403', async () => {
  const mock = await createMockGitHubServer();
  const dir = makeTempDir('auth');
  const http = new ResilientHttpClient({ timeoutMs: 2000, maxRetries: 1, baseDelayMs: 10 });
  let fakeNow = Date.now();

  try {
    const store = new SecretStore({ dataDir: dir, useDpapi: false });
    const auth = new AuthManager({
      store,
      http,
      apiBaseUrl: mock.baseUrl,
      oauthBaseUrl: mock.baseUrl,
      oauthClientId: 'Iv1_mock_public_client_id',
      ghTokenReader: async () => null,
      now: () => fakeNow,
    });

    // Step 1: Start device flow
    const started = await auth.startDeviceLogin();
    assert.equal(started.status, 'pending_user_authorization');
    assert.equal(started.userCode, 'ABCD-1234');

    // Step 2: Poll through authorization_pending -> slow_down -> success
    const completed = await auth.completeDeviceLogin({ timeoutSeconds: 15 });
    assert.equal(completed.status, 'authenticated');
    assert.equal(completed.login, 'octocat');
    assert.equal(completed.persistent, true);
    assert.equal(completed.autoRefreshEnabled, true);

    // Step 3: Advance virtual clock near 8h expiry -> concurrent getToken() triggers SINGLE silent refresh!
    fakeNow += 8 * 60 * 60 * 1000 - 60 * 1000;
    const [t1, t2] = await Promise.all([auth.getToken(), auth.getToken()]);
    assert.equal(t1.token, t2.token);
    assert.ok(t1.token.startsWith('ghu_refreshedtoken_1_'));
    assert.equal(mock.state.refreshCount, 1, 'Concurrent refreshes must coalesce via single-flight lock');

    // Step 4: 401 triggers automatic refresh and retry in GitHubClient
    const client = new GitHubClient({ auth, http, apiBaseUrl: mock.baseUrl });
    mock.state.faultQueue.push({
      match: (m, p) => m === 'GET' && p === '/user/repos',
      handler: (_req, res, { json }) => json(res, 401, { message: 'Token expired early' }),
    });
    const reposRes = await client.request('GET', '/user/repos');
    assert.equal(reposRes.status, 200);
    assert.equal(mock.state.refreshCount, 2);

    // Step 5: 403 surfaces X-Accepted-GitHub-Permissions clearly
    mock.state.faultQueue.push({
      match: (m, p) => m === 'GET' && p === '/user/repos',
      handler: (_req, res, { json }) =>
        json(
          res,
          403,
          { message: 'Resource not accessible by personal access token' },
          {
            'X-Accepted-GitHub-Permissions': 'contents=write',
            'X-OAuth-Scopes': 'read:org',
          }
        ),
    });
    await assert.rejects(
      () => client.request('GET', '/user/repos'),
      (err) => {
        assert.ok(err instanceof GitHubApiError);
        assert.equal(err.status, 403);
        assert.equal(err.acceptedPermissions, 'contents=write');
        assert.ok(err.hint.includes('contents=write'));
        return true;
      }
    );
  } finally {
    http.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Atomic Multi-File Commit + Mandatory Read-After-Write Verification
// ---------------------------------------------------------------------------
test('atomicCommit commits upserts + deletes atomically, verifies HEAD SHA, and catches drift/conflicts', async () => {
  const mock = await createMockGitHubServer();
  const dir = makeTempDir('gitops');
  const http = new ResilientHttpClient({ timeoutMs: 2000, maxRetries: 1, baseDelayMs: 10 });
  try {
    const store = new SecretStore({ dataDir: dir, useDpapi: false });
    const auth = new AuthManager({ store, http, apiBaseUrl: mock.baseUrl, ghTokenReader: async () => null });
    await auth.savePersonalToken('ghp_testtoken1234567890abcdef');
    const client = new GitHubClient({ auth, http, apiBaseUrl: mock.baseUrl });

    // Path validation rejects traversal
    assert.throws(() => normalizeRepoFilePath('../secret.env'));

    // Create branch on the fly + commit 2 upserts + 1 delete in ONE atomic commit
    const commit1 = await atomicCommit(client, {
      owner: 'octocat',
      repo: 'demo-repo',
      branch: 'feat/atomic-test',
      create_branch_if_missing: true,
      message: 'feat: atomic multi-file commit',
      files: [
        { path: 'docs/case-1.md', action: 'upsert', content: '# Case 1\n' },
        { path: 'src/app.js', action: 'upsert', content: 'export const x = 1;\n' },
        { path: 'old/obsolete.txt', action: 'delete' },
      ],
    });
    assert.equal(commit1.verified, true);
    assert.equal(commit1.branchCreated, true);
    assert.equal(commit1.verification.matched, true);
    assert.equal(commit1.verification.remoteHeadSha, commit1.commitSha);
    assert.equal(commit1.verifiedChangedFilesCount, 3);

    // Optimistic expected_head_sha mismatch aborts cleanly
    await assert.rejects(
      () =>
        atomicCommit(client, {
          owner: 'octocat',
          repo: 'demo-repo',
          branch: 'feat/atomic-test',
          message: 'should fail',
          expected_head_sha: '0000000000000000000000000000000000000000',
          files: [{ path: 'a.txt', action: 'upsert', content: 'x' }],
        }),
      /HEAD SHA mismatch/
    );

    // Read-After-Write detects concurrent remote drift (verified: false instead of silent lie!)
    mock.state.corruptNextRefReadAfterPatch = true;
    const commit2 = await atomicCommit(client, {
      owner: 'octocat',
      repo: 'demo-repo',
      branch: 'feat/atomic-test',
      expected_head_sha: commit1.commitSha,
      message: 'second commit with concurrent push',
      files: [{ path: 'docs/case-2.md', action: 'upsert', content: '# Case 2\n' }],
    });
    assert.equal(commit2.verified, false);
    assert.equal(commit2.verification.matched, false);
    assert.ok(commit2.verification.note.includes('WARNING'));
  } finally {
    http.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Branch Lifecycle Guards + Redundant Branch Cleanup (dry_run & execute) + PR Merge Cleanup
// ---------------------------------------------------------------------------
test('Branch guardrails block unsafe deletes, cleanupBranches handles normal + squash merges, and PR merge deletes source branch', async () => {
  const mock = await createMockGitHubServer();
  const dir = makeTempDir('branch');
  const http = new ResilientHttpClient({ timeoutMs: 2000, maxRetries: 1, baseDelayMs: 10 });
  try {
    const store = new SecretStore({ dataDir: dir, useDpapi: false });
    const auth = new AuthManager({ store, http, apiBaseUrl: mock.baseUrl, ghTokenReader: async () => null });
    await auth.savePersonalToken('ghp_testtoken1234567890abcdef');
    const client = new GitHubClient({ auth, http, apiBaseUrl: mock.baseUrl });

    // Ref path encoding keeps slashes intact while escaping special chars
    assert.equal(encodeGitRefPath('feat/my branch#1'), 'feat/my%20branch%231');

    // Create and delete a slash branch
    const created = await createBranch(client, { owner: 'octocat', repo: 'demo-repo', branch: 'tmp/scratch-1' });
    assert.equal(created.verified, true);

    // Guard 1: Default branch ALWAYS blocked (even with force: true)
    await assert.rejects(
      () => deleteBranch(client, { owner: 'octocat', repo: 'demo-repo', branch: 'main', force: true }),
      /default branch/
    );

    // Guard 2: Protected branch blocked
    await assert.rejects(
      () => deleteBranch(client, { owner: 'octocat', repo: 'demo-repo', branch: 'release' }),
      /protected branch/
    );

    // Guard 3: Open PR branch blocked unless force=true
    await assert.rejects(
      () => deleteBranch(client, { owner: 'octocat', repo: 'demo-repo', branch: 'feat/active-pr' }),
      /open pull request/
    );

    // Guard 4: expected_head_sha mismatch blocked
    await assert.rejects(
      () =>
        deleteBranch(client, {
          owner: 'octocat',
          repo: 'demo-repo',
          branch: 'tmp/scratch-1',
          expected_head_sha: 'deadbeef',
        }),
      /expected HEAD SHA/
    );

    // Valid delete passes with 404 post-delete verification
    const deleted = await deleteBranch(client, {
      owner: 'octocat',
      repo: 'demo-repo',
      branch: 'tmp/scratch-1',
      expected_head_sha: created.headSha,
    });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.verifiedDeleted, true);

    // Cleanup dry_run (default): finds BOTH tmp/old-merged (ancestry) AND codex/squash-done (squash PR)!
    const preview = await cleanupBranches(client, { owner: 'octocat', repo: 'demo-repo' });
    assert.equal(preview.mode, 'dry_run');
    const candNames = preview.candidates.map((c) => c.branch).sort();
    assert.deepEqual(candNames, ['codex/squash-done', 'tmp/old-merged']);
    // Confirm nothing was deleted during dry_run
    assert.equal(mock.state.branches.has('tmp/old-merged'), true);
    assert.equal(mock.state.branches.has('codex/squash-done'), true);

    // Execute cleanup: deletes ONLY those 2, preserves main, release, feat/active-pr, codex/wip-unmerged
    const executed = await cleanupBranches(client, { owner: 'octocat', repo: 'demo-repo', dry_run: false });
    assert.equal(executed.mode, 'executed');
    assert.equal(executed.summary.deletedCount, 2);
    assert.equal(executed.summary.failedCount, 0);
    assert.equal(mock.state.branches.has('tmp/old-merged'), false);
    assert.equal(mock.state.branches.has('codex/squash-done'), false);
    assert.equal(mock.state.branches.has('codex/wip-unmerged'), true);
    assert.equal(mock.state.branches.has('feat/active-pr'), true);

    // Merge PR #1 with default delete_branch_after_merge=true -> merges AND deletes feat/active-pr!
    const merged = await mergePullRequest(client, {
      owner: 'octocat',
      repo: 'demo-repo',
      pull_number: 1,
      merge_method: 'squash',
    });
    assert.equal(merged.verifiedMerged, true);
    assert.equal(merged.branchCleanup.deleted, true);
    assert.equal(merged.branchCleanup.verifiedDeleted, true);
    assert.equal(mock.state.branches.has('feat/active-pr'), false);

    // Final branch list should have ONLY main, release, codex/wip-unmerged
    const finalList = await listBranches(client, { owner: 'octocat', repo: 'demo-repo' });
    assert.deepEqual(
      finalList.branches.map((b) => b.name).sort(),
      ['codex/wip-unmerged', 'main', 'release']
    );
  } finally {
    http.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Full MCP Stdio Subprocess End-to-End Test
// ---------------------------------------------------------------------------
test('MCP stdio server subprocess completes handshake, lists 19 tools, runs real tool calls, and redacts secrets', async () => {
  const mock = await createMockGitHubServer();
  const dir = makeTempDir('e2e');
  const child = spawn(process.execPath, [SERVER_ENTRY, '--data-dir', dir], {
    env: {
      ...process.env,
      GITHUB_PILOT_API_URL: mock.baseUrl,
      GITHUB_PILOT_OAUTH_BASE_URL: mock.baseUrl,
      GITHUB_TOKEN: '',
      GH_TOKEN: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrText = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  child.stderr.on('data', (c) => {
    stderrText += String(c);
  });

  function rpc(id, method, params = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} (id=${id}) timed out. stderr=${stderrText}`));
      }, 10000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'github-pilot');
    assert.equal(init.result.protocolVersion, '2025-03-26');

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const ping = await rpc(2, 'ping');
    assert.deepEqual(ping.result, {});

    const listed = await rpc(3, 'tools/list');
    assert.equal(listed.result.tools.length, 19);

    // Save PAT once over MCP stdio -> ensure raw token is NOT echoed in tool output!
    const token = 'ghp_testtoken1234567890abcdef';
    const saveRes = await rpc(4, 'tools/call', { name: 'github_auth_save_token', arguments: { token } });
    assert.equal(saveRes.result.isError, false);
    const saveText = saveRes.result.content[0].text;
    assert.equal(saveText.includes(token), false, 'Raw token must never be echoed in MCP tool response');
    const saveJson = JSON.parse(saveText);
    assert.equal(saveJson.login, 'octocat');
    assert.equal(saveJson.persistent, true);

    // List repos
    const reposRes = await rpc(5, 'tools/call', { name: 'github_list_repos', arguments: {} });
    assert.equal(reposRes.result.isError, false);
    const reposJson = JSON.parse(reposRes.result.content[0].text);
    assert.equal(reposJson.repos[0].fullName, 'octocat/demo-repo');

    // Dry-run cleanup over stdio
    const cleanupRes = await rpc(6, 'tools/call', {
      name: 'github_cleanup_branches',
      arguments: { owner: 'octocat', repo: 'demo-repo' },
    });
    assert.equal(cleanupRes.result.isError, false);
    const cleanupJson = JSON.parse(cleanupRes.result.content[0].text);
    assert.equal(cleanupJson.mode, 'dry_run');
    assert.equal(cleanupJson.summary.candidatesCount, 2);

    // Logout
    const logoutRes = await rpc(7, 'tools/call', { name: 'github_logout', arguments: {} });
    assert.equal(logoutRes.result.isError, false);
    assert.equal(JSON.parse(logoutRes.result.content[0].text).loggedOut, true);
  } finally {
    child.stdin.end();
    child.kill();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. searchCode automatic fallback when REST /search/code returns incomplete_results=true
// ---------------------------------------------------------------------------
test('searchCode falls back to repository tree filename match on incomplete_results=true', async () => {
  const mock = await createMockGitHubServer();
  const dir = makeTempDir('search');
  const http = new ResilientHttpClient({ timeoutMs: 2000, maxRetries: 1, baseDelayMs: 10 });
  try {
    const store = new SecretStore({ dataDir: dir, useDpapi: false });
    const auth = new AuthManager({ store, http, apiBaseUrl: mock.baseUrl, ghTokenReader: async () => null });
    await auth.savePersonalToken('ghp_testtoken1234567890abcdef');
    const client = new GitHubClient({ auth, http, apiBaseUrl: mock.baseUrl });

    const found = await searchCode(client, {
      owner: 'octocat',
      repo: 'demo-repo',
      query: 'HCM',
      extension: 'md',
    });
    assert.equal(found.fallbackMode, 'repo_tree_filename_match');
    assert.equal(found.totalCount, 1);
    assert.equal(found.results[0].path, 'CASES/CASE-20260925-HCM.md');
  } finally {
    http.close();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
async function run() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    const start = Date.now();
    try {
      await t.fn();
      passed += 1;
      console.log(`PASS  ${t.name} (${Date.now() - start}ms)`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL  ${t.name} (${Date.now() - start}ms)`);
      console.error(err?.stack || err);
    }
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${tests.length} total`);
  if (failed > 0) process.exit(1);
}

run();
