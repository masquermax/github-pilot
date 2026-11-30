---
name: github-branch-cleanup
description: Audit and safely delete redundant, merged, or temporary GitHub branches (including squash-merged PR branches) with dry-run previews and multi-layer branch protection guardrails.
---

# Safe Redundant Branch Cleanup

Use this workflow when a repository has accumulated redundant temporary branches (e.g., from automated agents, Codex/ChatGPT connectors, or merged feature PRs).

## Step 1: Dry-Run Audit First (Mandatory)
1. Call `github_cleanup_branches` with `dry_run: true` (the safe default).
   - Keep `merged_only: true` by default so unmerged work is never touched unless the user explicitly asks to purge unmerged temporary branches (e.g. matching a specific `prefixes` list such as `["tmp/", "codex/", "ai/"]`).
   - Note that `github_cleanup_branches` automatically detects BOTH standard ancestry merges (`ahead_by === 0`) and squash/rebase-merged PRs (exact HEAD SHA match), while strictly protecting the default branch, protected branches, and any branch with an open PR.

## Step 2: Present Clear Preview & Get Confirmation
Show the user a compact table of:
- **Candidates to delete**: branch name, HEAD SHA (short), and merge/match reason.
- **Preserved / Skipped**: summary of default, protected, open-PR, and unmerged branches that will remain untouched.

Wait for explicit confirmation before deleting anything.

## Step 3: Execute Verified Deletion
1. Call `github_cleanup_branches` with `dry_run: false` and the exact confirmed filter parameters (or call `github_delete_branch` with `expected_head_sha` for individual branches).
2. Report the verified results: `deletedCount`, `failedCount`, and confirm `verifiedDeleted === true` for each deleted branch.
