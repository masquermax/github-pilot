---
name: github-reliable-commit
description: Execute reliable, verified multi-file GitHub commits, pull requests, and post-merge branch cleanup without partial commits, silent timeouts, or leftover temporary branches.
---

# Reliable GitHub Commit & PR Lifecycle

Use this workflow whenever the user wants to edit files in a GitHub repository, commit changes, open a pull request, or merge changes cleanly.

## Step 1: Verify Auth & Base Branch State
1. Call `github_auth_status` if authentication has not been confirmed in this session.
   - If unauthenticated, run `github_login_start` -> ask the user to authorize in browser -> run `github_login_complete` (or use `github_auth_save_token` if they prefer a fine-grained PAT).
2. Call `github_list_branches` on `owner/repo` to identify the default branch and capture the latest `headSha` of the target branch.

## Step 2: Confirm the Write Plan
Before mutating GitHub, present a concise summary and obtain user confirmation:
- Target `owner/repo` and branch (note whether a new feature branch will be created).
- Exact list of files to `upsert` or `delete` and the commit message.
- Whether a Pull Request will be opened after the commit.

## Step 3: Commit Atomically and Verify Remote HEAD
1. Call `github_atomic_commit` with all file changes in **one single call** (pass `expected_head_sha` when committing to an existing branch to prevent overwriting concurrent commits).
2. Inspect the returned `verification` block:
   - Confirm `verified === true` and `verification.matched === true`.
   - Report the exact `commitSha` and `commitUrl` to the user.
   - If `verified === false`, stop immediately and alert the user to the `remoteHeadSha` mismatch—never claim the commit succeeded.

## Step 4: Pull Request & Zero-Leftover Merge
1. If requested, open a PR via `github_create_pull_request`.
2. When merging via `github_merge_pull_request`, keep `delete_branch_after_merge: true` (unless the user explicitly asks to keep the branch) and confirm both `verifiedMerged === true` and `branchCleanup.verifiedDeleted === true`.
