---
name: github-repo-explorer
description: Explore GitHub repositories, codebases, documentation, and synced case-study libraries efficiently without flooding context.
---

# Low-Context GitHub Repository Explorer

Use this workflow to inspect remote GitHub repositories, read specific files, or search a case-study / knowledge repository shared across tools (such as Codex, ChatGPT exports, and Antigravity).

## Procedure
1. **Locate the Repository**: If the user did not specify `owner/repo`, call `github_list_repos` (sorted by `updated`) to find the right repo and default branch.
2. **Map Before Reading**:
   - Call `github_get_repo_tree` (non-recursive at root first, or recursive with a targeted `path` prefix like `cases/` or `src/`).
   - If looking for a specific concept, keyword, or historical case, call `github_search_code` scoped to `owner` and `repo` (and optional `path` / `extension`).
3. **Read Selectively**:
   - If the repository has an index file (such as `INDEX.md`, `README.md`, or `AGENTS.md`), read that first via `github_read_file`.
   - Use `start_line` and `end_line` when inspecting large files so context stays focused and accurate.
4. **Cite Exact Provenance**: Always include the repository name, branch/ref, file path, and relevant line numbers in your answer.
