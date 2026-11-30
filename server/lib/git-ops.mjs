/**
 * Reliable repository read and atomic multi-file commit operations.
 * Core reliability guarantees:
 * 1. Atomic multi-file commits via GitHub Git Data API (blobs -> tree -> commit -> ref)
 *    supporting simultaneous upsert + delete in ONE commit (no half-applied commits).
 * 2. Content-addressed blob/tree creation is idempotent & safely retried on network blips.
 * 3. Mandatory Read-After-Write Verification: re-fetches remote branch ref & commit
 *    after update and verifies remote HEAD SHA matches before claiming success.
 */

import { encodeGitRefPath, encodeRepoPath } from './github-client.mjs';

/**
 * Validate and normalize a repository-relative file path.
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeRepoFilePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('File path must be a non-empty string.');
  }
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`Invalid repository file path: "${rawPath}". Must not contain empty segments, ".", or "..".`);
  }
  return normalized;
}

/**
 * List repositories accessible to the authenticated user.
 */
export async function listRepos(client, params = {}) {
  const perPage = Math.min(Math.max(1, Number(params.limit) || 30), 100);
  const res = await client.request('GET', '/user/repos', {
    query: {
      sort: params.sort || 'updated',
      direction: params.direction || 'desc',
      affiliation: params.affiliation || 'owner,collaborator,organization_member',
      visibility: params.visibility || 'all',
      per_page: perPage,
      page: Number(params.page) || 1,
    },
    idempotent: true,
  });

  const repos = Array.isArray(res.data) ? res.data : [];
  return {
    count: repos.length,
    repos: repos.map((r) => ({
      fullName: r.full_name,
      owner: r.owner?.login,
      name: r.name,
      private: Boolean(r.private),
      defaultBranch: r.default_branch,
      description: r.description || '',
      updatedAt: r.updated_at,
      pushedAt: r.pushed_at,
      htmlUrl: r.html_url,
      permissions: r.permissions || null,
    })),
  };
}

/**
 * Inspect repository tree (directory listing or filtered recursive tree).
 */
export async function getRepoTree(client, params) {
  const { owner, repo } = params;
  let ref = params.ref;
  if (!ref) {
    const repoRes = await client.request('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      idempotent: true,
    });
    ref = repoRes.data.default_branch;
  }

  const prefix = params.path ? normalizeRepoFilePath(params.path) : '';
  const maxEntries = Math.min(Math.max(1, Number(params.max_entries) || 200), 1000);

  if (params.recursive) {
    const treeRes = await client.request(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeGitRefPath(ref)}`,
      {
        query: { recursive: '1' },
        idempotent: true,
      }
    );
    let entries = Array.isArray(treeRes.data?.tree) ? treeRes.data.tree : [];
    if (prefix) {
      const prefixSlash = `${prefix}/`;
      entries = entries.filter((e) => e.path === prefix || e.path.startsWith(prefixSlash));
    }
    const truncatedByCap = entries.length > maxEntries;
    const sliced = entries.slice(0, maxEntries);
    return {
      owner,
      repo,
      ref,
      prefix: prefix || '/',
      recursive: true,
      totalMatched: entries.length,
      truncated: Boolean(treeRes.data?.truncated) || truncatedByCap,
      entries: sliced.map((e) => ({
        path: e.path,
        type: e.type,
        size: e.size ?? null,
        sha: e.sha,
      })),
    };
  }

  const contentPath = prefix
    ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(prefix)}`
    : `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;

  const res = await client.request('GET', contentPath, {
    query: { ref },
    idempotent: true,
  });

  const list = Array.isArray(res.data) ? res.data : [res.data];
  return {
    owner,
    repo,
    ref,
    prefix: prefix || '/',
    recursive: false,
    totalMatched: list.length,
    truncated: list.length > maxEntries,
    entries: list.slice(0, maxEntries).map((item) => ({
      path: item.path,
      type: item.type,
      size: item.size ?? null,
      sha: item.sha,
    })),
  };
}

/**
 * Read a file from a GitHub repository with optional line range slicing.
 */
export async function readFile(client, params) {
  const { owner, repo } = params;
  const cleanPath = normalizeRepoFilePath(params.path);
  const res = await client.request(
    'GET',
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(cleanPath)}`,
    {
      query: params.ref ? { ref: params.ref } : undefined,
      idempotent: true,
    }
  );

  if (Array.isArray(res.data)) {
    throw new Error(`Path "${cleanPath}" is a directory, not a file. Use github_get_repo_tree instead.`);
  }

  const encoding = res.data.encoding || 'base64';
  let text = '';
  if (typeof res.data.content === 'string') {
    text =
      encoding === 'base64'
        ? Buffer.from(res.data.content.replace(/\n/g, ''), 'base64').toString('utf8')
        : res.data.content;
  }

  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.max(1, Number(params.start_line) || 1);
  const endLine = params.end_line
    ? Math.min(totalLines, Math.max(startLine, Number(params.end_line)))
    : Math.min(totalLines, startLine + 499); // Cap default read at 500 lines to protect context

  const slicedText = lines.slice(startLine - 1, endLine).join('\n');

  return {
    owner,
    repo,
    path: res.data.path,
    ref: params.ref || '(default branch)',
    sha: res.data.sha,
    size: res.data.size,
    totalLines,
    returnedRange: { startLine, endLine },
    truncated: endLine < totalLines,
    htmlUrl: res.data.html_url,
    content: slicedText,
  };
}

/**
 * Search code/docs/cases across GitHub repositories.
 */
export async function searchCode(client, params) {
  const baseQuery = String(params.query || '').trim();
  if (!baseQuery) {
    throw new Error('Search query must be non-empty.');
  }
  const qualifiers = [baseQuery];
  if (params.owner && params.repo) {
    qualifiers.push(`repo:${params.owner}/${params.repo}`);
  } else if (params.owner) {
    qualifiers.push(`user:${params.owner}`);
  }
  if (params.path) {
    qualifiers.push(`path:${params.path}`);
  }
  if (params.extension) {
    qualifiers.push(`extension:${params.extension}`);
  }

  const perPage = Math.min(Math.max(1, Number(params.limit) || 20), 50);
  const res = await client.request('GET', '/search/code', {
    query: {
      q: qualifiers.join(' '),
      per_page: perPage,
      page: Number(params.page) || 1,
    },
    idempotent: true,
  });

  const items = Array.isArray(res.data?.items) ? res.data.items : [];
  const incompleteResults = Boolean(res.data?.incomplete_results);

  // Fallback for private/unindexed repos where GitHub's legacy REST /search/code returns incomplete_results=true & 0 items
  if (items.length === 0 && incompleteResults && params.owner && params.repo) {
    try {
      const tree = await getRepoTree(client, {
        owner: params.owner,
        repo: params.repo,
        path: params.path,
        recursive: true,
        max_entries: 1000,
      });
      const terms = baseQuery
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 0 && !t.includes(':'));
      const extFilter = params.extension ? `.${String(params.extension).replace(/^\./, '').toLowerCase()}` : null;

      const matchedEntries = tree.entries
        .filter((entry) => entry.type === 'blob')
        .filter((entry) => {
          const lowerPath = entry.path.toLowerCase();
          if (extFilter && !lowerPath.endsWith(extFilter)) return false;
          if (terms.length === 0) return true;
          return terms.some((term) => lowerPath.includes(term));
        });

      return {
        query: qualifiers.join(' '),
        totalCount: matchedEntries.length,
        incompleteResults: true,
        fallbackMode: 'repo_tree_filename_match',
        note:
          'GitHub REST /search/code returned incomplete_results=true with 0 items (common on private or recently indexed repos). Fell back to matching file paths in the repository tree; use github_read_file on INDEX.md or matched files for full-text inspection.',
        results: matchedEntries.slice(0, perPage).map((entry) => ({
          repo: `${params.owner}/${params.repo}`,
          path: entry.path,
          sha: entry.sha,
          htmlUrl: `https://github.com/${params.owner}/${params.repo}/blob/${tree.ref}/${entry.path}`,
        })),
      };
    } catch {
      // Preserve original REST search response if tree fallback fails
    }
  }

  return {
    query: qualifiers.join(' '),
    totalCount: res.data?.total_count ?? items.length,
    incompleteResults,
    results: items.map((item) => ({
      repo: item.repository?.full_name,
      path: item.path,
      sha: item.sha,
      htmlUrl: item.html_url,
    })),
  };
}

/**
 * Atomically commit one or more file upserts/deletes in a SINGLE Git commit,
 * followed by mandatory Read-After-Write verification against GitHub's remote ref.
 */
export async function atomicCommit(client, params) {
  const { owner, repo, branch, message } = params;
  if (!owner || !repo || !branch || !message) {
    throw new Error('owner, repo, branch, and message are all required.');
  }
  if (!Array.isArray(params.files) || params.files.length === 0) {
    throw new Error('files must be a non-empty array of file changes.');
  }

  // Validate and deduplicate file operations up front before touching GitHub
  const seenPaths = new Set();
  const normalizedFiles = params.files.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`files[${idx}] must be an object.`);
    }
    const cleanPath = normalizeRepoFilePath(entry.path);
    if (seenPaths.has(cleanPath)) {
      throw new Error(`Duplicate file path in commit: "${cleanPath}".`);
    }
    seenPaths.add(cleanPath);

    const action = entry.action || 'upsert';
    if (action !== 'upsert' && action !== 'delete') {
      throw new Error(`files[${idx}].action must be "upsert" or "delete", got "${action}".`);
    }
    if (action === 'upsert' && typeof entry.content !== 'string') {
      throw new Error(`files[${idx}].content must be a string when action is "upsert".`);
    }
    const encoding = entry.encoding || 'utf-8';
    if (encoding !== 'utf-8' && encoding !== 'base64') {
      throw new Error(`files[${idx}].encoding must be "utf-8" or "base64".`);
    }
    const mode = entry.mode || '100644';
    if (mode !== '100644' && mode !== '100755') {
      throw new Error(`files[${idx}].mode must be "100644" or "100755".`);
    }
    return {
      path: cleanPath,
      action,
      content: entry.content,
      encoding,
      mode,
    };
  });

  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const branchEnc = encodeGitRefPath(branch);

  // Step 1: Resolve target branch ref (or base branch if creating on the fly)
  let refExists = true;
  let headSha = null;
  const targetRefRes = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${branchEnc}`,
    { idempotent: true, allowNotFound: true }
  );

  if (targetRefRes.notFound) {
    if (!params.create_branch_if_missing) {
      throw new Error(
        `Branch "${branch}" does not exist in ${owner}/${repo}. Create it first via github_create_branch or pass create_branch_if_missing: true.`
      );
    }
    refExists = false;
    let baseBranch = params.base_branch;
    if (!baseBranch) {
      const repoRes = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}`, {
        idempotent: true,
      });
      baseBranch = repoRes.data.default_branch;
    }
    const baseRefRes = await client.request(
      'GET',
      `/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${encodeGitRefPath(baseBranch)}`,
      { idempotent: true }
    );
    headSha = baseRefRes.data.object.sha;
  } else {
    headSha = targetRefRes.data.object.sha;
  }

  // Step 2: Optimistic concurrency lock check
  if (params.expected_head_sha && headSha !== params.expected_head_sha) {
    throw new Error(
      `HEAD SHA mismatch on branch "${branch}": expected ${params.expected_head_sha}, but remote HEAD is ${headSha}. Fetch latest changes before committing.`
    );
  }

  // Step 3: Fetch base commit to get base_tree SHA
  const baseCommitRes = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/git/commits/${headSha}`,
    { idempotent: true }
  );
  const baseTreeSha = baseCommitRes.data.tree.sha;

  // Step 4: Create blobs (content-addressed -> 100% idempotent & retry-safe!)
  const treeEntries = [];
  for (const file of normalizedFiles) {
    if (file.action === 'delete') {
      treeEntries.push({
        path: file.path,
        mode: '100644',
        type: 'blob',
        sha: null,
      });
    } else {
      const blobRes = await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/git/blobs`, {
        body: {
          content: file.content,
          encoding: file.encoding,
        },
        idempotent: true,
      });
      treeEntries.push({
        path: file.path,
        mode: file.mode,
        type: 'blob',
        sha: blobRes.data.sha,
      });
    }
  }

  // Step 5: Create tree (content-addressed -> idempotent & retry-safe!)
  const newTreeRes = await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/git/trees`, {
    body: {
      base_tree: baseTreeSha,
      tree: treeEntries,
    },
    idempotent: true,
  });
  const newTreeSha = newTreeRes.data.sha;

  // Step 6: Create commit object
  const newCommitRes = await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/git/commits`, {
    body: {
      message,
      tree: newTreeSha,
      parents: [headSha],
    },
    idempotent: true,
  });
  const newCommitSha = newCommitRes.data.sha;

  // Step 7: Advance or create branch ref (never force-push)
  if (refExists) {
    await client.request('PATCH', `/repos/${ownerEnc}/${repoEnc}/git/refs/heads/${branchEnc}`, {
      body: {
        sha: newCommitSha,
        force: false,
      },
      idempotent: false,
    });
  } else {
    await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/git/refs`, {
      body: {
        ref: `refs/heads/${branch}`,
        sha: newCommitSha,
      },
      idempotent: false,
    });
  }

  // Step 8: MANDATORY Read-After-Write Verification!
  const verifiedRefRes = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${branchEnc}`,
    { idempotent: true }
  );
  const remoteHeadSha = verifiedRefRes.data?.object?.sha || null;
  const matched = remoteHeadSha === newCommitSha;

  let verifiedCommitUrl = newCommitRes.data?.html_url || `https://github.com/${owner}/${repo}/commit/${newCommitSha}`;
  let verifiedFileCount = normalizedFiles.length;
  try {
    const commitCheck = await client.request(
      'GET',
      `/repos/${ownerEnc}/${repoEnc}/commits/${newCommitSha}`,
      { idempotent: true }
    );
    if (commitCheck.data?.html_url) {
      verifiedCommitUrl = commitCheck.data.html_url;
    }
    if (Array.isArray(commitCheck.data?.files)) {
      verifiedFileCount = commitCheck.data.files.length;
    }
  } catch {
    // Ref match already confirmed commit presence; commit detail fetch is best-effort enrichment
  }

  return {
    verified: matched,
    owner,
    repo,
    branch,
    branchCreated: !refExists,
    commitSha: newCommitSha,
    parentSha: headSha,
    commitUrl: verifiedCommitUrl,
    filesRequested: normalizedFiles.map((f) => ({ path: f.path, action: f.action })),
    verifiedChangedFilesCount: verifiedFileCount,
    verification: {
      remoteHeadSha,
      expectedCommitSha: newCommitSha,
      matched,
      verifiedAt: new Date().toISOString(),
      note: matched
        ? 'Read-after-write check PASSED: remote branch HEAD matches the new commit SHA.'
        : 'WARNING: Remote branch HEAD does NOT match the created commit SHA (another push may have landed concurrently). Inspect remote HEAD immediately.',
    },
  };
}
