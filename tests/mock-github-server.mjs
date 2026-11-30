/**
 * Stateful local mock GitHub OAuth + REST API server for automated testing.
 * Supports fault injection (timeouts, 502, 429, 401 refresh, 403 permission headers,
 * concurrent HEAD drift) without any external network access.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { URL } from 'node:url';

function sha1(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', reject);
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({ raw });
      }
    });
  });
}

export async function createMockGitHubServer() {
  const state = {
    validTokens: new Map([
      ['ghp_testtoken1234567890abcdef', { login: 'octocat', scopes: 'repo, read:org' }],
    ]),
    devicePollCount: 0,
    refreshCount: 0,
    faultQueue: [], // Array of { match: (method, path) => bool, handler: (req, res) => void }
    requestLog: [],
    repo: {
      owner: 'octocat',
      name: 'demo-repo',
      default_branch: 'main',
    },
    branches: new Map(), // name -> { sha, protected, aheadBy, lastCommitDate }
    blobs: new Map(),
    trees: new Map(),
    commits: new Map(),
    prs: [],
    issues: [],
    nextPrNumber: 10,
    nextIssueNumber: 100,
    corruptNextRefReadAfterPatch: false,
  };

  // Seed initial commit & branches
  const mainCommitSha = sha1('initial-main-commit');
  const mainTreeSha = sha1('initial-main-tree');
  state.trees.set(mainTreeSha, [{ path: 'README.md', mode: '100644', type: 'blob', sha: sha1('# Demo') }]);
  state.commits.set(mainCommitSha, {
    sha: mainCommitSha,
    tree: { sha: mainTreeSha },
    message: 'Initial commit',
    parents: [],
    files: [{ filename: 'README.md' }],
    commit: { committer: { date: '2026-01-01T00:00:00Z' } },
  });

  const mergedSha = sha1('merged-branch-commit');
  const squashMergedSha = sha1('squash-merged-branch-commit');
  const unmergedSha = sha1('unmerged-branch-commit');
  const openPrSha = sha1('open-pr-branch-commit');
  const protectedSha = sha1('protected-branch-commit');

  for (const [s, d] of [
    [mergedSha, '2026-01-02T00:00:00Z'],
    [squashMergedSha, '2026-01-03T00:00:00Z'],
    [unmergedSha, '2026-11-29T00:00:00Z'],
    [openPrSha, '2026-11-25T00:00:00Z'],
    [protectedSha, '2026-01-01T00:00:00Z'],
  ]) {
    state.commits.set(s, {
      sha: s,
      tree: { sha: mainTreeSha },
      message: `Commit ${s.slice(0, 7)}`,
      parents: [mainCommitSha],
      files: [],
      commit: { committer: { date: d } },
    });
  }

  state.branches.set('main', { sha: mainCommitSha, protected: true, aheadBy: 0 });
  state.branches.set('release', { sha: protectedSha, protected: true, aheadBy: 0 });
  state.branches.set('tmp/old-merged', { sha: mergedSha, protected: false, aheadBy: 0 });
  state.branches.set('codex/squash-done', { sha: squashMergedSha, protected: false, aheadBy: 2 });
  state.branches.set('codex/wip-unmerged', { sha: unmergedSha, protected: false, aheadBy: 3 });
  state.branches.set('feat/active-pr', { sha: openPrSha, protected: false, aheadBy: 1 });

  state.prs.push(
    {
      number: 1,
      title: 'Active feature PR',
      state: 'open',
      draft: false,
      merged: false,
      merged_at: null,
      head: { ref: 'feat/active-pr', sha: openPrSha, repo: { owner: { login: 'octocat' }, name: 'demo-repo' } },
      base: { ref: 'main' },
      user: { login: 'octocat' },
      updated_at: '2026-11-28T00:00:00Z',
      html_url: 'https://github.com/octocat/demo-repo/pull/1',
    },
    {
      number: 2,
      title: 'Squashed PR',
      state: 'closed',
      draft: false,
      merged: true,
      merged_at: '2026-10-01T00:00:00Z',
      head: { ref: 'codex/squash-done', sha: squashMergedSha, repo: { owner: { login: 'octocat' }, name: 'demo-repo' } },
      base: { ref: 'main' },
      user: { login: 'octocat' },
      updated_at: '2026-10-01T00:00:00Z',
      html_url: 'https://github.com/octocat/demo-repo/pull/2',
    }
  );

  function json(res, status, data, extraHeaders = {}) {
    const body = data === null || data === undefined ? '' : JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-RateLimit-Remaining': '4999',
      'X-RateLimit-Limit': '5000',
      'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600),
      ...extraHeaders,
    });
    res.end(body);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    state.requestLog.push({ method, pathname, query: url.search });

    // Fault injection hook (FIFO matching)
    const faultIdx = state.faultQueue.findIndex((f) => f.match(method, pathname));
    if (faultIdx !== -1) {
      const [fault] = state.faultQueue.splice(faultIdx, 1);
      fault.handler(req, res, { json });
      return;
    }

    // OAuth endpoints (no bearer auth)
    if (method === 'POST' && pathname === '/login/device/code') {
      const body = await readJsonBody(req);
      if (!body.client_id) {
        return json(res, 400, { error: 'invalid_client', error_description: 'Missing client_id' });
      }
      state.devicePollCount = 0;
      return json(res, 200, {
        device_code: 'mock_device_code_999',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 1,
      });
    }

    if (method === 'POST' && pathname === '/login/oauth/access_token') {
      const body = await readJsonBody(req);
      if (body.grant_type === 'refresh_token') {
        state.refreshCount += 1;
        const nextAccess = `ghu_refreshedtoken_${state.refreshCount}_${'x'.repeat(16)}`;
        const nextRefresh = `ghr_refreshedrefresh_${state.refreshCount}_${'y'.repeat(16)}`;
        state.validTokens.set(nextAccess, { login: 'octocat', scopes: 'repo, read:org' });
        return json(res, 200, {
          access_token: nextAccess,
          token_type: 'bearer',
          scope: 'repo,read:org',
          expires_in: 28800,
          refresh_token: nextRefresh,
          refresh_token_expires_in: 15897600,
        });
      }

      state.devicePollCount += 1;
      if (state.devicePollCount === 1) {
        return json(res, 200, { error: 'authorization_pending' });
      }
      if (state.devicePollCount === 2) {
        return json(res, 200, { error: 'slow_down', interval: 1 });
      }
      const accessToken = 'ghu_deviceflowtoken1234567890abcd';
      const refreshToken = 'ghr_deviceflowrefresh1234567890ab';
      state.validTokens.set(accessToken, { login: 'octocat', scopes: 'repo, read:org' });
      return json(res, 200, {
        access_token: accessToken,
        token_type: 'bearer',
        scope: 'repo,read:org',
        expires_in: 28800,
        refresh_token: refreshToken,
        refresh_token_expires_in: 15897600,
      });
    }

    // Auth check for REST API endpoints
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const tokenMeta = state.validTokens.get(token);
    if (!tokenMeta) {
      return json(res, 401, { message: 'Bad credentials' });
    }
    const scopeHeaders = { 'X-OAuth-Scopes': tokenMeta.scopes };

    // GET /user
    if (method === 'GET' && pathname === '/user') {
      return json(res, 200, { login: tokenMeta.login, name: 'The Octocat', id: 1 }, scopeHeaders);
    }

    // GET /user/repos
    if (method === 'GET' && pathname === '/user/repos') {
      return json(
        res,
        200,
        [
          {
            full_name: 'octocat/demo-repo',
            owner: { login: 'octocat' },
            name: 'demo-repo',
            private: true,
            default_branch: 'main',
            description: 'Demo repository',
            updated_at: '2026-11-29T00:00:00Z',
            pushed_at: '2026-11-29T00:00:00Z',
            html_url: 'https://github.com/octocat/demo-repo',
            permissions: { admin: true, push: true, pull: true },
          },
        ],
        scopeHeaders
      );
    }

    // GET /search/code (simulates GitHub REST private-repo incomplete_results=true)
    if (method === 'GET' && pathname === '/search/code') {
      return json(res, 200, { total_count: 0, incomplete_results: true, items: [] }, scopeHeaders);
    }

    // GET /repos/octocat/demo-repo/git/trees/:ref
    if (method === 'GET' && pathname.startsWith('/repos/octocat/demo-repo/git/trees/')) {
      return json(
        res,
        200,
        {
          sha: mainTreeSha,
          truncated: false,
          tree: [
            { path: 'README.md', mode: '100644', type: 'blob', size: 120, sha: sha1('README.md') },
            { path: 'CASES/CASE-20260925-HCM.md', mode: '100644', type: 'blob', size: 800, sha: sha1('CASES/HCM') },
            { path: 'DECISIONS/URS-rules.md', mode: '100644', type: 'blob', size: 500, sha: sha1('DECISIONS/URS') },
          ],
        },
        scopeHeaders
      );
    }

    // GET /repos/octocat/demo-repo
    if (method === 'GET' && pathname === '/repos/octocat/demo-repo') {
      return json(res, 200, { default_branch: state.repo.default_branch, full_name: 'octocat/demo-repo' }, scopeHeaders);
    }

    // GET /repos/octocat/demo-repo/branches
    if (method === 'GET' && pathname === '/repos/octocat/demo-repo/branches') {
      const list = Array.from(state.branches.entries()).map(([name, info]) => ({
        name,
        protected: info.protected,
        commit: { sha: info.sha },
      }));
      return json(res, 200, list, scopeHeaders);
    }

    // GET /repos/octocat/demo-repo/branches/:branch
    if (method === 'GET' && pathname.startsWith('/repos/octocat/demo-repo/branches/')) {
      const branch = decodeURIComponent(pathname.slice('/repos/octocat/demo-repo/branches/'.length));
      const info = state.branches.get(branch);
      if (!info) return json(res, 404, { message: 'Branch not found' }, scopeHeaders);
      return json(res, 200, { name: branch, protected: info.protected, commit: { sha: info.sha } }, scopeHeaders);
    }

    // GET /repos/octocat/demo-repo/git/ref/heads/...
    if (method === 'GET' && pathname.startsWith('/repos/octocat/demo-repo/git/ref/heads/')) {
      const branch = pathname
        .slice('/repos/octocat/demo-repo/git/ref/heads/'.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      const info = state.branches.get(branch);
      if (!info) return json(res, 404, { message: 'Not Found' }, scopeHeaders);
      return json(res, 200, { ref: `refs/heads/${branch}`, object: { sha: info.sha, type: 'commit' } }, scopeHeaders);
    }

    // POST /repos/octocat/demo-repo/git/refs
    if (method === 'POST' && pathname === '/repos/octocat/demo-repo/git/refs') {
      const body = await readJsonBody(req);
      const branch = String(body.ref || '').replace(/^refs\/heads\//, '');
      if (state.branches.has(branch)) {
        return json(res, 422, { message: 'Reference already exists' }, scopeHeaders);
      }
      state.branches.set(branch, { sha: body.sha, protected: false, aheadBy: 0 });
      return json(res, 201, { ref: body.ref, object: { sha: body.sha } }, scopeHeaders);
    }

    // PATCH /repos/octocat/demo-repo/git/refs/heads/...
    if (method === 'PATCH' && pathname.startsWith('/repos/octocat/demo-repo/git/refs/heads/')) {
      const branch = pathname
        .slice('/repos/octocat/demo-repo/git/refs/heads/'.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      const body = await readJsonBody(req);
      const info = state.branches.get(branch);
      if (!info) return json(res, 404, { message: 'Not Found' }, scopeHeaders);
      if (state.corruptNextRefReadAfterPatch) {
        state.corruptNextRefReadAfterPatch = false;
        info.sha = sha1('concurrent-external-push');
      } else {
        info.sha = body.sha;
      }
      return json(res, 200, { ref: `refs/heads/${branch}`, object: { sha: info.sha } }, scopeHeaders);
    }

    // DELETE /repos/octocat/demo-repo/git/refs/heads/...
    if (method === 'DELETE' && pathname.startsWith('/repos/octocat/demo-repo/git/refs/heads/')) {
      const branch = pathname
        .slice('/repos/octocat/demo-repo/git/refs/heads/'.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      if (!state.branches.has(branch)) return json(res, 404, { message: 'Reference does not exist' }, scopeHeaders);
      state.branches.delete(branch);
      res.writeHead(204, scopeHeaders);
      res.end();
      return;
    }

    // Git Data API: blobs, trees, commits
    if (method === 'POST' && pathname === '/repos/octocat/demo-repo/git/blobs') {
      const body = await readJsonBody(req);
      const s = sha1(`blob:${body.encoding}:${body.content}`);
      state.blobs.set(s, body);
      return json(res, 201, { sha: s }, scopeHeaders);
    }

    if (method === 'POST' && pathname === '/repos/octocat/demo-repo/git/trees') {
      const body = await readJsonBody(req);
      const s = sha1(`tree:${body.base_tree}:${JSON.stringify(body.tree)}`);
      state.trees.set(s, body.tree);
      return json(res, 201, { sha: s, tree: body.tree }, scopeHeaders);
    }

    if (method === 'POST' && pathname === '/repos/octocat/demo-repo/git/commits') {
      const body = await readJsonBody(req);
      const s = sha1(`commit:${body.tree}:${body.message}:${JSON.stringify(body.parents)}`);
      const treeEntries = state.trees.get(body.tree) || [];
      state.commits.set(s, {
        sha: s,
        tree: { sha: body.tree },
        message: body.message,
        parents: body.parents,
        html_url: `https://github.com/octocat/demo-repo/commit/${s}`,
        files: treeEntries.map((e) => ({ filename: e.path })),
        commit: { committer: { date: new Date().toISOString() } },
      });
      return json(
        res,
        201,
        { sha: s, tree: { sha: body.tree }, html_url: `https://github.com/octocat/demo-repo/commit/${s}` },
        scopeHeaders
      );
    }

    if (method === 'GET' && pathname.startsWith('/repos/octocat/demo-repo/git/commits/')) {
      const s = pathname.slice('/repos/octocat/demo-repo/git/commits/'.length);
      const c = state.commits.get(s);
      if (!c) return json(res, 404, { message: 'Commit not found' }, scopeHeaders);
      return json(res, 200, c, scopeHeaders);
    }

    if (method === 'GET' && pathname.startsWith('/repos/octocat/demo-repo/commits/')) {
      const s = pathname.slice('/repos/octocat/demo-repo/commits/'.length);
      const c = state.commits.get(s);
      if (!c) return json(res, 404, { message: 'Commit not found' }, scopeHeaders);
      return json(res, 200, c, scopeHeaders);
    }

    // Compare endpoint
    if (method === 'GET' && pathname.startsWith('/repos/octocat/demo-repo/compare/')) {
      const spec = pathname.slice('/repos/octocat/demo-repo/compare/'.length);
      const [, headPart] = spec.split('...');
      const branch = headPart.split('/').map(decodeURIComponent).join('/');
      const info = state.branches.get(branch);
      if (!info) return json(res, 404, { message: 'Not Found' }, scopeHeaders);
      return json(
        res,
        200,
        {
          status: info.aheadBy === 0 ? 'behind' : 'ahead',
          ahead_by: info.aheadBy,
          behind_by: 1,
        },
        scopeHeaders
      );
    }

    // Pull requests
    if (method === 'GET' && pathname === '/repos/octocat/demo-repo/pulls') {
      const st = url.searchParams.get('state') || 'open';
      const head = url.searchParams.get('head');
      let list = state.prs.filter((p) => st === 'all' || p.state === st);
      if (head) {
        const [, refName] = head.includes(':') ? head.split(':') : ['', head];
        list = list.filter((p) => p.head.ref === refName);
      }
      return json(res, 200, list, scopeHeaders);
    }

    if (method === 'POST' && pathname === '/repos/octocat/demo-repo/pulls') {
      const body = await readJsonBody(req);
      const headBranch = state.branches.get(body.head);
      const pr = {
        number: state.nextPrNumber++,
        title: body.title,
        state: 'open',
        draft: Boolean(body.draft),
        merged: false,
        merged_at: null,
        head: { ref: body.head, sha: headBranch?.sha || sha1(body.head), repo: { owner: { login: 'octocat' }, name: 'demo-repo' } },
        base: { ref: body.base || 'main' },
        user: { login: 'octocat' },
        updated_at: new Date().toISOString(),
        html_url: `https://github.com/octocat/demo-repo/pull/${state.nextPrNumber - 1}`,
      };
      state.prs.push(pr);
      return json(res, 201, pr, scopeHeaders);
    }

    if (method === 'GET' && /^\/repos\/octocat\/demo-repo\/pulls\/\d+$/.test(pathname)) {
      const num = Number(pathname.split('/').pop());
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) return json(res, 404, { message: 'Not Found' }, scopeHeaders);
      return json(res, 200, pr, scopeHeaders);
    }

    if (method === 'PUT' && /^\/repos\/octocat\/demo-repo\/pulls\/\d+\/merge$/.test(pathname)) {
      const num = Number(pathname.split('/')[5]);
      const pr = state.prs.find((p) => p.number === num);
      if (!pr) return json(res, 404, { message: 'Not Found' }, scopeHeaders);
      pr.state = 'closed';
      pr.merged = true;
      pr.merged_at = new Date().toISOString();
      pr.merge_commit_sha = sha1(`merge-pr-${num}`);
      return json(res, 200, { merged: true, sha: pr.merge_commit_sha }, scopeHeaders);
    }

    return json(res, 404, { message: `Unhandled mock route: ${method} ${pathname}` }, scopeHeaders);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
