/**
 * Pull Request and Issue operations with post-merge verification and optional
 * automatic source-branch cleanup so temporary branches never pile up.
 */

import { deleteBranch } from './branch-ops.mjs';

export async function listPullRequests(client, params) {
  const { owner, repo } = params;
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);

  const res = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}/pulls`, {
    query: {
      state: params.state || 'open',
      head: params.head || undefined,
      base: params.base || undefined,
      sort: params.sort || 'updated',
      direction: params.direction || 'desc',
      per_page: Math.min(Math.max(1, Number(params.limit) || 20), 100),
      page: Number(params.page) || 1,
    },
    idempotent: true,
  });

  const prs = Array.isArray(res.data) ? res.data : [];
  return {
    owner,
    repo,
    count: prs.length,
    pullRequests: prs.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: Boolean(pr.draft),
      headBranch: pr.head?.ref,
      headSha: pr.head?.sha,
      baseBranch: pr.base?.ref,
      author: pr.user?.login,
      updatedAt: pr.updated_at,
      mergedAt: pr.merged_at || null,
      htmlUrl: pr.html_url,
    })),
  };
}

export async function createPullRequest(client, params) {
  const { owner, repo, title, head, base } = params;
  if (!owner || !repo || !title || !head) {
    throw new Error('owner, repo, title, and head are required.');
  }
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);

  let targetBase = base;
  if (!targetBase) {
    const repoRes = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}`, {
      idempotent: true,
    });
    targetBase = repoRes.data.default_branch;
  }

  const res = await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/pulls`, {
    body: {
      title,
      head,
      base: targetBase,
      body: params.body || '',
      draft: Boolean(params.draft),
    },
    idempotent: false,
  });

  return {
    created: true,
    owner,
    repo,
    number: res.data.number,
    title: res.data.title,
    state: res.data.state,
    draft: Boolean(res.data.draft),
    headBranch: res.data.head?.ref,
    baseBranch: res.data.base?.ref,
    htmlUrl: res.data.html_url,
  };
}

/**
 * Merge a Pull Request and optionally delete its source branch cleanly (with verification).
 */
export async function mergePullRequest(client, params) {
  const { owner, repo, pull_number } = params;
  if (!owner || !repo || !pull_number) {
    throw new Error('owner, repo, and pull_number are required.');
  }

  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const mergeMethod = params.merge_method || 'squash';
  if (!['merge', 'squash', 'rebase'].includes(mergeMethod)) {
    throw new Error('merge_method must be one of "merge", "squash", or "rebase".');
  }

  // Fetch PR first to know head branch & repo (for safe post-merge branch cleanup)
  const prBefore = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/pulls/${Number(pull_number)}`,
    { idempotent: true }
  );

  const headBranch = prBefore.data.head?.ref;
  const headSha = prBefore.data.head?.sha;
  const isSameRepoHead =
    prBefore.data.head?.repo?.owner?.login?.toLowerCase() === owner.toLowerCase() &&
    prBefore.data.head?.repo?.name?.toLowerCase() === repo.toLowerCase();

  const mergeBody = {
    merge_method: mergeMethod,
  };
  if (params.commit_title) mergeBody.commit_title = params.commit_title;
  if (params.commit_message) mergeBody.commit_message = params.commit_message;
  if (params.sha || headSha) mergeBody.sha = params.sha || headSha;

  const mergeRes = await client.request(
    'PUT',
    `/repos/${ownerEnc}/${repoEnc}/pulls/${Number(pull_number)}/merge`,
    {
      body: mergeBody,
      idempotent: false,
    }
  );

  // Post-merge verification
  const prAfter = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/pulls/${Number(pull_number)}`,
    { idempotent: true }
  );
  const verifiedMerged = Boolean(prAfter.data.merged);

  const shouldDeleteBranch = params.delete_branch_after_merge !== false;
  let branchCleanup = null;
  if (shouldDeleteBranch && verifiedMerged && headBranch && isSameRepoHead) {
    try {
      branchCleanup = await deleteBranch(client, {
        owner,
        repo,
        branch: headBranch,
        expected_head_sha: headSha,
        force: false,
      });
    } catch (err) {
      branchCleanup = {
        deleted: false,
        verifiedDeleted: false,
        branch: headBranch,
        error: err.message,
      };
    }
  } else if (shouldDeleteBranch && !isSameRepoHead) {
    branchCleanup = {
      deleted: false,
      skipped: true,
      reason: 'Source branch belongs to a fork repository, skipped deletion.',
    };
  }

  return {
    merged: Boolean(mergeRes.data?.merged),
    verifiedMerged,
    mergeCommitSha: mergeRes.data?.sha || prAfter.data.merge_commit_sha || null,
    mergeMethod,
    pullNumber: Number(pull_number),
    htmlUrl: prAfter.data.html_url,
    branchCleanup,
  };
}

export async function listIssues(client, params) {
  const { owner, repo } = params;
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);

  const res = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}/issues`, {
    query: {
      state: params.state || 'open',
      labels: params.labels || undefined,
      per_page: Math.min(Math.max(1, Number(params.limit) || 20), 100),
      page: Number(params.page) || 1,
    },
    idempotent: true,
  });

  // GitHub's /issues endpoint includes PRs; filter to pure issues unless include_prs is true
  let items = Array.isArray(res.data) ? res.data : [];
  if (!params.include_prs) {
    items = items.filter((item) => !item.pull_request);
  }

  return {
    owner,
    repo,
    count: items.length,
    issues: items.map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      author: item.user?.login,
      labels: Array.isArray(item.labels) ? item.labels.map((l) => (typeof l === 'string' ? l : l.name)) : [],
      comments: item.comments,
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
    })),
  };
}

export async function createIssue(client, params) {
  const { owner, repo, title } = params;
  if (!owner || !repo || !title) {
    throw new Error('owner, repo, and title are required.');
  }
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);

  const res = await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/issues`, {
    body: {
      title,
      body: params.body || '',
      labels: Array.isArray(params.labels) ? params.labels : undefined,
      assignees: Array.isArray(params.assignees) ? params.assignees : undefined,
    },
    idempotent: false,
  });

  return {
    created: true,
    owner,
    repo,
    number: res.data.number,
    title: res.data.title,
    state: res.data.state,
    htmlUrl: res.data.html_url,
  };
}
