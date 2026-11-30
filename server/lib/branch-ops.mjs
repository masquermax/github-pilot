/**
 * Complete GitHub branch lifecycle operations:
 * - listBranches: annotated with default, protected, and open-PR status
 * - createBranch: creates a branch and verifies the remote ref exists
 * - deleteBranch: 4-layer safety guardrails (default branch, protected branch,
 *   expected_head_sha optimistic lock, open PR protection) + post-delete 404 verification
 * - cleanupBranches: audits and batch-cleans redundant merged/temporary branches
 *   (supports regular merge AND squash-merge detection; defaults to dry_run=true)
 */

import { encodeGitRefPath } from './github-client.mjs';

/**
 * Fetch all open PRs for a repository (paginated up to 300) indexed by head branch name.
 */
async function fetchOpenPrsByHeadBranch(client, owner, repo) {
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const map = new Map();

  for (let page = 1; page <= 3; page += 1) {
    const res = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}/pulls`, {
      query: { state: 'open', per_page: 100, page },
      idempotent: true,
    });
    const prs = Array.isArray(res.data) ? res.data : [];
    for (const pr of prs) {
      // Only match PRs originating from the same repository (not cross-repo forks with same branch name)
      const headRepoOwner = pr.head?.repo?.owner?.login;
      const headRepoName = pr.head?.repo?.name;
      if (
        headRepoOwner &&
        headRepoName &&
        (headRepoOwner.toLowerCase() !== owner.toLowerCase() ||
          headRepoName.toLowerCase() !== repo.toLowerCase())
      ) {
        continue;
      }
      const refName = pr.head?.ref;
      if (!refName) continue;
      if (!map.has(refName)) map.set(refName, []);
      map.get(refName).push({
        number: pr.number,
        title: pr.title,
        htmlUrl: pr.html_url,
      });
    }
    if (prs.length < 100) break;
  }

  return map;
}

/**
 * List branches in a repository with default/protected/open-PR metadata.
 */
export async function listBranches(client, params) {
  const { owner, repo } = params;
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const limit = Math.min(Math.max(1, Number(params.limit) || 100), 300);

  const [repoRes, openPrMap] = await Promise.all([
    client.request('GET', `/repos/${ownerEnc}/${repoEnc}`, { idempotent: true }),
    params.include_open_prs === false
      ? Promise.resolve(new Map())
      : fetchOpenPrsByHeadBranch(client, owner, repo),
  ]);

  const defaultBranch = repoRes.data.default_branch;
  const branches = [];
  const maxPages = Math.ceil(limit / 100);

  for (let page = 1; page <= maxPages; page += 1) {
    const perPage = Math.min(100, limit - branches.length);
    const res = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}/branches`, {
      query: { per_page: perPage, page },
      idempotent: true,
    });
    const batch = Array.isArray(res.data) ? res.data : [];
    branches.push(...batch);
    if (batch.length < perPage) break;
  }

  const prefix = typeof params.prefix === 'string' && params.prefix.length > 0 ? params.prefix : null;
  const filtered = prefix ? branches.filter((b) => b.name.startsWith(prefix)) : branches;

  return {
    owner,
    repo,
    defaultBranch,
    totalReturned: filtered.length,
    branches: filtered.map((b) => {
      const openPrs = openPrMap.get(b.name) || [];
      return {
        name: b.name,
        headSha: b.commit?.sha || null,
        isDefault: b.name === defaultBranch,
        protected: Boolean(b.protected),
        hasOpenPr: openPrs.length > 0,
        openPrs,
      };
    }),
  };
}

/**
 * Create a new branch from a base branch or SHA, and verify creation on GitHub.
 */
export async function createBranch(client, params) {
  const { owner, repo, branch } = params;
  if (!owner || !repo || !branch) {
    throw new Error('owner, repo, and branch are required.');
  }

  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  let baseSha = params.from_sha || null;
  let baseBranchUsed = params.from_branch || null;

  if (!baseSha) {
    if (!baseBranchUsed) {
      const repoRes = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}`, {
        idempotent: true,
      });
      baseBranchUsed = repoRes.data.default_branch;
    }
    const baseRefRes = await client.request(
      'GET',
      `/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${encodeGitRefPath(baseBranchUsed)}`,
      { idempotent: true }
    );
    baseSha = baseRefRes.data.object.sha;
  }

  await client.request('POST', `/repos/${ownerEnc}/${repoEnc}/git/refs`, {
    body: {
      ref: `refs/heads/${branch}`,
      sha: baseSha,
    },
    idempotent: false,
  });

  // Read-after-write verification
  const verifiedRef = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${encodeGitRefPath(branch)}`,
    { idempotent: true }
  );
  const remoteSha = verifiedRef.data?.object?.sha || null;

  return {
    verified: remoteSha === baseSha,
    owner,
    repo,
    branch,
    baseBranch: baseBranchUsed,
    headSha: remoteSha,
    expectedSha: baseSha,
    verification: {
      matched: remoteSha === baseSha,
      verifiedAt: new Date().toISOString(),
    },
  };
}

/**
 * Safely delete a branch with 4-layer guardrails and post-delete verification:
 * 1. Always blocks deleting the repository's default branch.
 * 2. Blocks deleting protected branches.
 * 3. Checks expected_head_sha if provided (prevents wiping unreviewed commits).
 * 4. Blocks deleting branches with open PRs unless force=true.
 * 5. Verifies the remote ref returns 404 after deletion.
 */
export async function deleteBranch(client, params) {
  const { owner, repo, branch } = params;
  if (!owner || !repo || !branch) {
    throw new Error('owner, repo, and branch are required.');
  }

  const force = Boolean(params.force);
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const branchRefEnc = encodeGitRefPath(branch);

  // Guards 1, 2, 4 pre-fetch concurrently to reduce latency on high-RTT links
  const [repoRes, branchRes, openPrsRes] = await Promise.all([
    client.request('GET', `/repos/${ownerEnc}/${repoEnc}`, { idempotent: true }),
    client.request('GET', `/repos/${ownerEnc}/${repoEnc}/branches/${encodeURIComponent(branch)}`, {
      idempotent: true,
      allowNotFound: true,
    }),
    client.request('GET', `/repos/${ownerEnc}/${repoEnc}/pulls`, {
      query: {
        state: 'open',
        head: `${owner}:${branch}`,
        per_page: 20,
      },
      idempotent: true,
    }),
  ]);

  // Guard 1: Check default branch
  const defaultBranch = repoRes.data.default_branch;
  if (branch === defaultBranch) {
    throw new Error(
      `Refused to delete default branch "${branch}" in ${owner}/${repo}. Deleting the default branch is always blocked for safety.`
    );
  }

  // Guard 2: Check branch existence & protected status
  if (branchRes.notFound) {
    return {
      deleted: false,
      alreadyAbsent: true,
      verifiedDeleted: true,
      owner,
      repo,
      branch,
      message: `Branch "${branch}" does not exist on ${owner}/${repo}.`,
    };
  }

  if (branchRes.data.protected) {
    throw new Error(
      `Refused to delete protected branch "${branch}" in ${owner}/${repo}. Remove branch protection rules on GitHub first if deletion is truly intended.`
    );
  }

  // Guard 3: Optimistic SHA check
  const remoteHeadSha = branchRes.data.commit?.sha || null;
  if (params.expected_head_sha && remoteHeadSha !== params.expected_head_sha) {
    throw new Error(
      `Refused to delete branch "${branch}": expected HEAD SHA ${params.expected_head_sha}, but remote HEAD is ${remoteHeadSha} (new commits may have landed).`
    );
  }

  // Guard 4: Open PR check
  const openPrs = Array.isArray(openPrsRes.data) ? openPrsRes.data : [];
  if (openPrs.length > 0 && !force) {
    const prSummary = openPrs.map((pr) => `#${pr.number} (${pr.title})`).join(', ');
    throw new Error(
      `Refused to delete branch "${branch}" because it has open pull request(s): ${prSummary}. Deleting this branch would automatically close those PR(s). Pass force: true only if you explicitly intend to close them.`
    );
  }

  // Execute DELETE /git/refs/heads/{branch}
  await client.request('DELETE', `/repos/${ownerEnc}/${repoEnc}/git/refs/heads/${branchRefEnc}`, {
    idempotent: true,
  });

  // Post-delete verification: confirm remote ref is gone (404)
  const checkRes = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${branchRefEnc}`,
    { idempotent: true, allowNotFound: true }
  );

  const verifiedDeleted = Boolean(checkRes.notFound);

  return {
    deleted: true,
    verifiedDeleted,
    owner,
    repo,
    branch,
    deletedHeadSha: remoteHeadSha,
    forcedWithOpenPrs: openPrs.length > 0 && force,
    verification: {
      verifiedDeleted,
      verifiedAt: new Date().toISOString(),
      note: verifiedDeleted
        ? 'Post-delete check PASSED: remote branch ref returned 404.'
        : 'WARNING: Remote branch ref still appears present after DELETE. Check repository rulesets.',
    },
  };
}

/**
 * Determine if a branch is safely merged into defaultBranch (handles BOTH standard merge
 * via `ahead_by === 0` AND squash/rebase merge via closed merged PR exact head SHA match).
 */
async function checkBranchMergeStatus(client, owner, repo, defaultBranch, branchName, headSha) {
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const compareSpec = `${encodeGitRefPath(defaultBranch)}...${encodeGitRefPath(branchName)}`;

  const compareRes = await client.request(
    'GET',
    `/repos/${ownerEnc}/${repoEnc}/compare/${compareSpec}`,
    { idempotent: true, allowNotFound: true }
  );

  if (!compareRes.notFound && compareRes.data) {
    const aheadBy = Number(compareRes.data.ahead_by ?? 0);
    const behindBy = Number(compareRes.data.behind_by ?? 0);
    if (aheadBy === 0) {
      return {
        isMerged: true,
        mergeReason: compareRes.data.status === 'identical' ? 'identical_to_default' : 'ancestry_merged',
        aheadBy,
        behindBy,
      };
    }

    // Check squash/rebase merged PR whose head SHA exactly matches current branch HEAD
    const closedPrRes = await client.request('GET', `/repos/${ownerEnc}/${repoEnc}/pulls`, {
      query: {
        state: 'closed',
        head: `${owner}:${branchName}`,
        per_page: 5,
      },
      idempotent: true,
    });
    const closedPrs = Array.isArray(closedPrRes.data) ? closedPrRes.data : [];
    const matchingMergedPr = closedPrs.find(
      (pr) => Boolean(pr.merged_at) && pr.head?.sha === headSha
    );
    if (matchingMergedPr) {
      return {
        isMerged: true,
        mergeReason: `pr_merged (#${matchingMergedPr.number}, exact HEAD match)`,
        aheadBy,
        behindBy,
        mergedPrNumber: matchingMergedPr.number,
      };
    }

    return {
      isMerged: false,
      mergeReason: `unmerged (ahead_by=${aheadBy}, behind_by=${behindBy})`,
      aheadBy,
      behindBy,
    };
  }

  return {
    isMerged: false,
    mergeReason: 'compare_unavailable',
    aheadBy: null,
    behindBy: null,
  };
}

/**
 * Audit and optionally batch-delete redundant / merged / temporary branches.
 * Defaults to dry_run: true so users ALWAYS inspect the exact deletion list first.
 */
export async function cleanupBranches(client, params) {
  const { owner, repo } = params;
  if (!owner || !repo) {
    throw new Error('owner and repo are required.');
  }

  const dryRun = params.dry_run !== false; // Safe default: true!
  const mergedOnly = params.merged_only !== false; // Safe default: true!
  const prefixes = Array.isArray(params.prefixes)
    ? params.prefixes.filter((p) => typeof p === 'string' && p.length > 0)
    : [];
  const excludeSet = new Set(
    Array.isArray(params.exclude_branches) ? params.exclude_branches : []
  );
  const olderThanDays =
    typeof params.older_than_days === 'number' && params.older_than_days > 0
      ? params.older_than_days
      : null;
  const maxDelete = Math.min(Math.max(1, Number(params.max_delete) || 20), 50);

  const listed = await listBranches(client, {
    owner,
    repo,
    limit: 200,
    include_open_prs: true,
  });

  const defaultBranch = listed.defaultBranch;
  const ownerEnc = encodeURIComponent(owner);
  const repoEnc = encodeURIComponent(repo);
  const cutoffMs = olderThanDays ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000 : null;

  const candidates = [];
  const skipped = [];

  for (const b of listed.branches) {
    if (b.isDefault) {
      skipped.push({ branch: b.name, reason: 'default_branch' });
      continue;
    }
    if (b.protected) {
      skipped.push({ branch: b.name, reason: 'protected_branch' });
      continue;
    }
    if (excludeSet.has(b.name)) {
      skipped.push({ branch: b.name, reason: 'explicitly_excluded' });
      continue;
    }
    if (b.hasOpenPr) {
      skipped.push({
        branch: b.name,
        reason: `has_open_pr (${b.openPrs.map((p) => `#${p.number}`).join(', ')})`,
      });
      continue;
    }
    if (prefixes.length > 0 && !prefixes.some((p) => b.name.startsWith(p))) {
      skipped.push({ branch: b.name, reason: 'prefix_not_matched' });
      continue;
    }

    let lastCommitDate = null;
    if (cutoffMs !== null && b.headSha) {
      const commitRes = await client.request(
        'GET',
        `/repos/${ownerEnc}/${repoEnc}/commits/${b.headSha}`,
        { idempotent: true }
      );
      const dateStr =
        commitRes.data?.commit?.committer?.date || commitRes.data?.commit?.author?.date || null;
      lastCommitDate = dateStr;
      if (dateStr && new Date(dateStr).getTime() > cutoffMs) {
        skipped.push({
          branch: b.name,
          reason: `newer_than_${olderThanDays}_days (${dateStr})`,
        });
        continue;
      }
    }

    const mergeInfo = await checkBranchMergeStatus(
      client,
      owner,
      repo,
      defaultBranch,
      b.name,
      b.headSha
    );

    if (mergedOnly && !mergeInfo.isMerged) {
      skipped.push({ branch: b.name, reason: mergeInfo.mergeReason });
      continue;
    }

    candidates.push({
      branch: b.name,
      headSha: b.headSha,
      isMerged: mergeInfo.isMerged,
      mergeReason: mergeInfo.mergeReason,
      lastCommitDate,
    });
  }

  if (dryRun) {
    return {
      mode: 'dry_run',
      owner,
      repo,
      defaultBranch,
      filters: { mergedOnly, prefixes, olderThanDays, maxDelete },
      summary: {
        totalBranchesScanned: listed.branches.length,
        candidatesCount: candidates.length,
        willDeleteCount: Math.min(candidates.length, maxDelete),
        skippedCount: skipped.length,
      },
      candidates: candidates.slice(0, maxDelete),
      overflowCandidatesCount: Math.max(0, candidates.length - maxDelete),
      skipped,
      nextStep:
        candidates.length > 0
          ? 'Review the candidates list above. To actually delete them, confirm with the user and call github_cleanup_branches with dry_run: false.'
          : 'No redundant branches matched the cleanup criteria.',
    };
  }

  // Execute deletions with exact HEAD SHA lock and post-delete verification
  const toDelete = candidates.slice(0, maxDelete);
  const deleted = [];
  const failed = [];

  for (const cand of toDelete) {
    try {
      const res = await deleteBranch(client, {
        owner,
        repo,
        branch: cand.branch,
        expected_head_sha: cand.headSha,
        force: false,
      });
      deleted.push({
        branch: cand.branch,
        headSha: cand.headSha,
        mergeReason: cand.mergeReason,
        verifiedDeleted: res.verifiedDeleted,
      });
    } catch (err) {
      failed.push({
        branch: cand.branch,
        headSha: cand.headSha,
        error: err.message,
      });
    }
  }

  return {
    mode: 'executed',
    owner,
    repo,
    defaultBranch,
    summary: {
      totalBranchesScanned: listed.branches.length,
      attemptedCount: toDelete.length,
      deletedCount: deleted.length,
      failedCount: failed.length,
      remainingCandidatesCount: Math.max(0, candidates.length - toDelete.length),
      skippedCount: skipped.length,
    },
    deleted,
    failed,
    skipped,
  };
}
