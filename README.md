# GitHub Pilot

English | [简体中文](./README.zh-CN.md)

**Reliable GitHub read/write plugin for Google Antigravity** — built to eliminate intermittent commit timeouts, silent false-success commits, cryptic `403` permission errors, repeated token pasting, and leftover temporary branches.

Zero runtime `npm` dependencies. Runs directly on **Node.js 16+** out of the box.

---

## Why GitHub Pilot?

Generic AI GitHub connectors frequently hit three real-world pain points:
1. **Unstable commits & silent failures** — multi-file edits sent file-by-file over flaky proxies leave half-applied commits or claim success when nothing actually landed on GitHub.
2. **Branch bloat ("can create, can't delete")** — creating temporary branches for every task without safely deleting them after merge leaves dozens of stale branches behind.
3. **Repeated token pasting & cryptic `403` errors** — forcing users to constantly re-paste tokens and hiding which exact GitHub permission was missing.

### How GitHub Pilot Solves Them
- **Authorize Once, Reuse Permanently**: Built-in **GitHub OAuth Device Flow** (RFC 8628, no `client_secret` required) with encrypted persistent storage (**Windows DPAPI CurrentUser** on Windows, `0600` files on macOS/Linux) and **automatic silent `refresh_token` renewal**. Also auto-reuses `gh` CLI credentials or a one-time saved PAT.
- **True Atomic Multi-File Commits + Read-After-Write Verification**: Uses GitHub's Git Data API (`blobs -> tree -> commit -> ref`) to commit multiple file upserts and deletes in **one single atomic commit**, then re-queries the remote branch ref to verify `remoteHeadSha === commitSha` before reporting success.
- **Resilient Direct HTTPS Client**: Per-request hard timeouts, exponential backoff on transient `429`/`5xx`/network errors, safe non-retry on non-idempotent POST timeouts, automatic `X-Accepted-GitHub-Permissions` translation on `403` errors, and automatic repo-tree filename fallback when GitHub REST `/search/code` returns `incomplete_results: true` on private repos.
- **Safe Branch Deletion & Redundant Cleanup**:
  - `github_delete_branch` enforces 4 guardrails (always blocks default branch & protected branches, blocks open-PR branches unless `force: true`, supports `expected_head_sha`) and verifies `404` after deletion.
  - `github_cleanup_branches` scans redundant branches (detecting **both** regular ancestry merges and squash/rebase-merged PRs via exact HEAD SHA match), previews candidates safely via `dry_run: true`, and cleans them with per-branch SHA locks.
  - `github_merge_pull_request` defaults to `delete_branch_after_merge: true` so temporary branches never pile up.

---

## Quick Start

### 1. Install
- **From GitHub (Antigravity CLI)**:
  ```bash
  agy plugin install github:masquermax/github-pilot
  # or full HTTPS URL:
  agy plugin install https://github.com/masquermax/github-pilot
  ```
- **From Local Path**:
  ```bash
  agy plugin install ./github-pilot
  ```
- **Manual Desktop Install (Antigravity 2.0)**:
  Copy this repository into `~/.gemini/config/plugins/github-pilot/` and enable **GitHub Pilot** under **Customizations -> Plugins**.

### 2. Authorize GitHub Once (30 Seconds)
Simply ask Antigravity:
> *"Connect my GitHub account and list my repositories"*

- **Option A — Browser OAuth (Recommended, Out-of-the-Box)**:
  Works immediately using the bundled public OAuth Device Flow Client ID (`config/oauth.json`, no secret required).
  1. The agent calls `github_login_start` and gives you `https://github.com/login/device` + an 8-character code.
  2. Open the link, enter the code, and click **Authorize**.
  3. Tell the agent *"Done"* — `github_login_complete` encrypts and persists your credential locally. Future restarts and conversations reuse it automatically with silent token refresh.
- **Option B — One-Time Fine-Grained PAT**:
  Create a Fine-grained PAT at https://github.com/settings/personal-access-tokens/new (`Contents: Read & write`, `Pull requests: Read & write`, `Issues: Read & write`, `Metadata: Read-only`) and save it once via `github_auth_save_token`. It is encrypted locally and never needs to be pasted again.
- **Option C — Existing `gh` CLI or `GITHUB_TOKEN`**:
  Automatically detected with zero extra setup.

---

## Common Usage Examples

- **Explore repos & knowledge bases**: *"List my GitHub repos, read `owner/repo/README.md`, and search for `URS` docs."*
- **Commit multiple files atomically**: *"Update `docs/guide.md`, add `src/helper.js`, and remove `src/legacy.js` in one atomic commit on branch `feat/cleanup` and verify the remote SHA."*
- **Audit & clean redundant temporary branches**: *"Run a dry-run branch cleanup audit on `owner/repo` to see which merged temporary branches can be safely deleted."*
- **Merge PR without leaving stale branches**: *"Squash-merge PR #12 on `owner/repo` and verify that its source branch is deleted."*

---

## Included Tools (19)

| Category | Tools |
| :--- | :--- |
| **Auth & Diagnostics** | `github_auth_status`, `github_login_start`, `github_login_complete`, `github_auth_save_token`, `github_logout` |
| **Read & Search** | `github_list_repos`, `github_get_repo_tree`, `github_read_file`, `github_search_code` |
| **Atomic Commits** | `github_atomic_commit` |
| **Branch Lifecycle** | `github_list_branches`, `github_create_branch`, `github_delete_branch`, `github_cleanup_branches` |
| **PRs & Issues** | `github_list_pull_requests`, `github_create_pull_request`, `github_merge_pull_request`, `github_list_issues`, `github_create_issue` |

## Included Skills & Safety Rules
- `skills/github-reliable-commit` — End-to-end verified atomic commit & zero-leftover PR merge workflow.
- `skills/github-branch-cleanup` — Dry-run audit and verified cleanup of redundant/merged temporary branches.
- `skills/github-repo-explorer` — Low-context exploration of repositories, docs, and shared case-study libraries.
- `rules/AGENTS.md` — Standing safety guardrails (explicit confirmation before writes/deletes, mandatory `verified === true` check, zero secret exposure).

---

## Troubleshooting

| Symptom | Cause & Built-in Handling |
| :--- | :--- |
| **`403 Resource not accessible`** | Check the `acceptedPermissions` and `hint` fields returned by GitHub Pilot (parsed from GitHub's `X-Accepted-GitHub-Permissions` header). Editing `.github/workflows/*` requires the `workflow` scope. |
| **Private repo code search returns `incompleteResults: true`** | GitHub's legacy REST `/search/code` often returns empty/incomplete shards for private repos. GitHub Pilot automatically falls back to `repo_tree_filename_match` and reports matched file paths so you can inspect them with `github_read_file`. |
| **Network jitter or slow commits** | GitHub Pilot applies per-request hard timeouts + exponential backoff retries on idempotent reads/blobs/trees, and always verifies the remote HEAD SHA after writing. |
| **Need to switch GitHub accounts** | Run `github_logout`, then run `github_login_start` to authorize another account. |

---

## Self-Hosting / Forking Guide

The published plugin already includes a public OAuth Device Flow Client ID (`config/oauth.json`), so end users can authorize immediately without creating an OAuth App. If you fork this repository under your own brand:

1. **Create Your Own Public OAuth App Client ID (60 seconds, free, no secret needed)**:
   - Open https://github.com/settings/developers -> **OAuth Apps** -> **New OAuth App**.
   - Fill **Application name** (e.g. `Pilot for GitHub` — GitHub forbids names starting with `GitHub` or `Gist`), **Homepage URL** (your repo URL), and **Authorization callback URL** (`http://localhost`).
   - Check **"Enable Device Flow"** and click **Register application**.
   - Copy the **Client ID** (public by RFC 8628 design; do **NOT** generate or store a client secret) into `config/oauth.json`.
2. **Update Metadata in `plugin.json`**:
   - Set `"author"`, `"homepage"`, and `"repository"` to your GitHub profile and public repository URL.
3. **Run Tests & Validation**:
   ```bash
   npm test
   agy plugin validate --strict .
   ```
4. **Tag & Submit**:
   - Push a semantic version tag (e.g. `v1.0.0`) to a public GitHub repository and submit via [Google Antigravity Build Plugins](https://antigravity.google/docs/build-plugins).

---

## Security & Privacy
- Credentials stay strictly on your local machine (`${PLUGIN_DATA}/auth.json`), encrypted with **Windows DPAPI (CurrentUser)** on Windows or `0600` permissions on macOS/Linux.
- All tokens (`ghp_`, `gho_`, `ghu_`, `ghr_`, `github_pat_`, `Bearer ...`) are scrubbed from stderr logs and tool responses.
- All write and destructive operations require explicit user confirmation under `rules/AGENTS.md`, and deleting the repository's default branch is hard-blocked in server code.

## License
[MIT](./LICENSE)
