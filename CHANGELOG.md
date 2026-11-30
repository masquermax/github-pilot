# Changelog

All notable changes to **GitHub Pilot** are documented in this file.

## [1.0.0] - 2026-11-30

### Added
- **Zero-dependency Node.js 16+ MCP stdio server** (`server/index.mjs`) exposing 19 GitHub tools.
- **Persistent browser OAuth Device Flow** (`github_login_start`, `github_login_complete`) with **Windows DPAPI (CurrentUser)** encryption on Windows, `0600` file storage on POSIX, single-flight automatic silent `refresh_token` renewal, one-time PAT fallback (`github_auth_save_token`), and automatic `gh` CLI / `GITHUB_TOKEN` detection.
- **Resilient direct HTTPS client** with keep-alive pooling, per-request hard timeouts, exponential backoff retries on `429`/`5xx`/network resets, safe non-retry on non-idempotent POST timeouts, and `X-Accepted-GitHub-Permissions` diagnostics on `403` errors.
- **Atomic multi-file commits** (`github_atomic_commit`) using GitHub's Git Data API (supporting simultaneous `upsert` and `delete`), `expected_head_sha` optimistic locking, and mandatory read-after-write HEAD SHA verification.
- **Safe branch lifecycle & redundant branch cleanup**:
  - `github_create_branch` with post-create ref verification.
  - `github_delete_branch` with 4-layer safety guardrails (hard-blocks default & protected branches, open-PR protection, `expected_head_sha` check) + concurrent pre-flight checks + post-delete `404` verification.
  - `github_cleanup_branches` with `dry_run: true` default preview, ancestry-merge AND squash-merge PR exact-HEAD detection, and per-branch SHA-locked verified deletion.
  - `github_merge_pull_request` with `delete_branch_after_merge: true` default so temporary branches do not accumulate.
- **Automatic repo-tree filename fallback** in `github_search_code` when GitHub's legacy REST `/search/code` returns `incomplete_results: true` with 0 items on private repos.
- **3 bundled Antigravity skills** (`github-reliable-commit`, `github-branch-cleanup`, `github-repo-explorer`), standing safety guardrails (`rules/AGENTS.md`), square dark/light-compatible vector logo (`assets/logo.svg`), bilingual docs (`README.md` / `README.zh-CN.md`), and 8 automated unit + stdio E2E tests plus strict plugin validator.
