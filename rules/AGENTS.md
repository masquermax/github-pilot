# GitHub Pilot Standing Rules

When the `github-pilot` plugin is active, follow these reliability and safety rules on every GitHub operation:

1. **Authenticate Once, Never Expose Secrets**
   - If a GitHub call fails with `AUTH_REQUIRED`, check `github_auth_status` first.
   - Prefer `github_login_start` + `github_login_complete` (browser OAuth Device Flow, persisted encrypted locally with automatic token refresh). Only fall back to `github_auth_save_token` if no OAuth Client ID is configured or the user prefers a fine-grained PAT.
   - Never print, echo, or commit raw GitHub tokens or `Authorization` headers.

2. **Explicit Confirmation Before Write or Destructive Actions**
   - Read-only queries (`github_auth_status`, `github_list_repos`, `github_get_repo_tree`, `github_read_file`, `github_search_code`, `github_list_branches`, `github_list_pull_requests`, `github_list_issues`, and `github_cleanup_branches` with `dry_run: true`) may run without interrupting the user.
   - Before executing any write or destructive operation (`github_atomic_commit`, `github_create_branch`, `github_delete_branch`, `github_cleanup_branches` with `dry_run: false`, `github_create_pull_request`, `github_merge_pull_request`, `github_create_issue`), clearly summarize the target `owner/repo`, branch, affected files or branches, and wait for explicit user confirmation.

3. **Zero Silent False-Successes (Read-After-Write Verification)**
   - Use `github_atomic_commit` so multi-file edits land in a single atomic commit rather than partial file-by-file updates.
   - Always check `verified === true` (for commits/branch creation) and `verifiedDeleted === true` (for branch deletion). If `verified` is `false`, warn the user immediately with the exact `remoteHeadSha` vs `expectedCommitSha` and never claim the operation succeeded.

4. **Prevent Redundant Temporary Branches**
   - When merging pull requests via `github_merge_pull_request`, keep `delete_branch_after_merge: true` (unless the user explicitly asks to keep the branch) so merged temporary branches are removed immediately.
   - When auditing redundant branches, always run `github_cleanup_branches` with `dry_run: true` first, present the exact candidate vs skipped breakdown, and only run `dry_run: false` after user confirmation.

5. **Surface Actionable Permission Diagnostics**
   - When a `403` error includes `acceptedPermissions` or `hint`, report the exact missing permission (e.g., `contents=write`, `pull_requests=write`, or `workflow` scope) so the user can fix it in one step.
