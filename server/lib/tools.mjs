/**
 * MCP tool catalog and dispatcher for GitHub Pilot.
 */

import { listRepos, getRepoTree, readFile, searchCode, atomicCommit } from './git-ops.mjs';
import { listBranches, createBranch, deleteBranch, cleanupBranches } from './branch-ops.mjs';
import {
  listPullRequests,
  createPullRequest,
  mergePullRequest,
  listIssues,
  createIssue,
} from './pr-issue-ops.mjs';

export const TOOL_DEFINITIONS = [
  {
    name: 'github_auth_status',
    description:
      'Check GitHub authentication status, active user login, token storage/refresh state, scopes, and remaining API rate limit.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'github_login_start',
    description:
      'Start browser-based GitHub OAuth Device Flow authorization (no client_secret needed). Returns a verification URL and 8-character code; once completed via github_login_complete, credentials persist encrypted permanently with automatic refresh.',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        client_id: {
          type: 'string',
          description: 'Optional override for public GitHub OAuth App Client ID (uses config/oauth.json by default).',
        },
        scopes: {
          type: 'string',
          description: 'Space-separated OAuth scopes (default: "repo read:org").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'github_login_complete',
    description:
      'Complete a pending GitHub OAuth Device Flow login after the user approves the code in their browser. Encrypts and persists the credential locally for permanent reuse across restarts.',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        timeout_seconds: {
          type: 'integer',
          description: 'How long to poll for browser approval (default 60, max 300).',
          minimum: 5,
          maximum: 300,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'github_auth_save_token',
    description:
      'Optional fallback: verify a GitHub Personal Access Token once and store it encrypted locally so it never needs to be pasted again.',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        token: {
          type: 'string',
          description: 'GitHub Fine-grained or Classic Personal Access Token.',
        },
      },
      required: ['token'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_logout',
    description: 'Delete locally persisted GitHub credentials from this machine.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'github_list_repos',
    description: 'List GitHub repositories accessible to the authenticated user.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        sort: { type: 'string', enum: ['updated', 'pushed', 'created', 'full_name'] },
        visibility: { type: 'string', enum: ['all', 'public', 'private'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        page: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'github_get_repo_tree',
    description: 'List files and directories in a repository branch (supports filtered recursive tree).',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        ref: { type: 'string', description: 'Branch name, tag, or commit SHA (defaults to repo default branch).' },
        path: { type: 'string', description: 'Optional subdirectory prefix filter.' },
        recursive: { type: 'boolean', description: 'When true, returns recursive tree under path.' },
        max_entries: { type: 'integer', minimum: 1, maximum: 1000 },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_read_file',
    description: 'Read a file from a GitHub repository with optional line range slicing.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string', description: 'Repository-relative file path.' },
        ref: { type: 'string', description: 'Branch name, tag, or commit SHA.' },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['owner', 'repo', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_search_code',
    description: 'Search code, docs, or case files across a specific repo or user account.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords.' },
        owner: { type: 'string', description: 'Optional user/org scope.' },
        repo: { type: 'string', description: 'Optional repo name (requires owner).' },
        path: { type: 'string', description: 'Optional path filter.' },
        extension: { type: 'string', description: 'Optional file extension without dot (e.g. md, ts).' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        page: { type: 'integer', minimum: 1 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_atomic_commit',
    description:
      'Commit one or multiple file upserts/deletes in a SINGLE atomic Git commit using the Git Data API, with mandatory Read-After-Write verification confirming the remote branch HEAD SHA matches.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Target branch name.' },
        message: { type: 'string', description: 'Git commit message.' },
        files: {
          type: 'array',
          minItems: 1,
          description: 'List of file changes to include atomically in this commit.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              action: { type: 'string', enum: ['upsert', 'delete'], default: 'upsert' },
              content: { type: 'string', description: 'Required when action is "upsert".' },
              encoding: { type: 'string', enum: ['utf-8', 'base64'], default: 'utf-8' },
              mode: { type: 'string', enum: ['100644', '100755'], default: '100644' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        expected_head_sha: {
          type: 'string',
          description: 'Optional optimistic lock: aborts if remote branch HEAD does not match.',
        },
        create_branch_if_missing: {
          type: 'boolean',
          description: 'Create the target branch from base_branch (or default branch) if it does not exist.',
        },
        base_branch: {
          type: 'string',
          description: 'Base branch when create_branch_if_missing is true.',
        },
      },
      required: ['owner', 'repo', 'branch', 'message', 'files'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_list_branches',
    description: 'List repository branches annotated with default, protected, HEAD SHA, and open PR status.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        prefix: { type: 'string', description: 'Optional branch name prefix filter (e.g. "tmp/", "codex/").' },
        limit: { type: 'integer', minimum: 1, maximum: 300 },
        include_open_prs: { type: 'boolean', default: true },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_create_branch',
    description: 'Create a new branch from a base branch or commit SHA, and verify the remote ref exists.',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'New branch name.' },
        from_branch: { type: 'string', description: 'Base branch name (defaults to repo default branch).' },
        from_sha: { type: 'string', description: 'Optional explicit base commit SHA.' },
      },
      required: ['owner', 'repo', 'branch'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_delete_branch',
    description:
      'Safely delete a repository branch with guardrails (always blocks default & protected branches; blocks open-PR branches unless force=true; supports expected_head_sha) and verifies remote deletion (404).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Branch name to delete.' },
        expected_head_sha: {
          type: 'string',
          description: 'Optional safety lock: refuses deletion if remote HEAD SHA changed.',
        },
        force: {
          type: 'boolean',
          description: 'Allow deleting a branch that has open pull request(s) (still blocks default/protected branches).',
          default: false,
        },
      },
      required: ['owner', 'repo', 'branch'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_cleanup_branches',
    description:
      'Scan and safely clean redundant/merged/temporary branches (supports both normal merge and squash-merge detection). Defaults to dry_run: true to preview candidates before deleting.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        dry_run: {
          type: 'boolean',
          description: 'When true (default), previews candidates without deleting anything.',
          default: true,
        },
        merged_only: {
          type: 'boolean',
          description: 'When true (default), only targets branches verified merged into the default branch.',
          default: true,
        },
        prefixes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of branch prefixes to target (e.g. ["tmp/", "codex/", "ai/"]).',
        },
        older_than_days: {
          type: 'number',
          description: 'Optional minimum age in days since last commit on the branch.',
          minimum: 0,
        },
        exclude_branches: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional exact branch names to always preserve.',
        },
        max_delete: {
          type: 'integer',
          description: 'Safety cap on branches deleted in one run (default 20, max 50).',
          minimum: 1,
          maximum: 50,
        },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_list_pull_requests',
    description: 'List pull requests in a repository.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' },
        head: { type: 'string' },
        base: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        page: { type: 'integer', minimum: 1 },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_create_pull_request',
    description: 'Create a pull request between two branches.',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        head: { type: 'string', description: 'Source branch name.' },
        base: { type: 'string', description: 'Target branch name (defaults to default branch).' },
        body: { type: 'string' },
        draft: { type: 'boolean', default: false },
      },
      required: ['owner', 'repo', 'title', 'head'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_merge_pull_request',
    description:
      'Merge a pull request with post-merge verification and optional automatic deletion of the source branch so temporary branches do not accumulate.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        pull_number: { type: 'integer', minimum: 1 },
        merge_method: { type: 'string', enum: ['squash', 'merge', 'rebase'], default: 'squash' },
        commit_title: { type: 'string' },
        commit_message: { type: 'string' },
        sha: { type: 'string', description: 'Optional expected head SHA for merge safety.' },
        delete_branch_after_merge: {
          type: 'boolean',
          description: 'When true, automatically deletes and verifies cleanup of the merged head branch.',
          default: true,
        },
      },
      required: ['owner', 'repo', 'pull_number'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_list_issues',
    description: 'List issues in a repository (filters out pull requests by default).',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' },
        labels: { type: 'string', description: 'Comma-separated label names.' },
        include_prs: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        page: { type: 'integer', minimum: 1 },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'github_create_issue',
    description: 'Create a new GitHub issue in a repository.',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
      },
      required: ['owner', 'repo', 'title'],
      additionalProperties: false,
    },
  },
];

/**
 * Create the tool call dispatcher bound to authManager and githubClient.
 */
export function createToolDispatcher({ auth, github }) {
  return async function callTool(name, args) {
    switch (name) {
      case 'github_auth_status':
        return auth.getStatus();
      case 'github_login_start':
        return auth.startDeviceLogin({
          clientId: args.client_id,
          scopes: args.scopes,
        });
      case 'github_login_complete':
        return auth.completeDeviceLogin({
          timeoutSeconds: args.timeout_seconds,
        });
      case 'github_auth_save_token':
        return auth.savePersonalToken(args.token);
      case 'github_logout':
        return auth.logout();
      case 'github_list_repos':
        return listRepos(github, args);
      case 'github_get_repo_tree':
        return getRepoTree(github, args);
      case 'github_read_file':
        return readFile(github, args);
      case 'github_search_code':
        return searchCode(github, args);
      case 'github_atomic_commit':
        return atomicCommit(github, args);
      case 'github_list_branches':
        return listBranches(github, args);
      case 'github_create_branch':
        return createBranch(github, args);
      case 'github_delete_branch':
        return deleteBranch(github, args);
      case 'github_cleanup_branches':
        return cleanupBranches(github, args);
      case 'github_list_pull_requests':
        return listPullRequests(github, args);
      case 'github_create_pull_request':
        return createPullRequest(github, args);
      case 'github_merge_pull_request':
        return mergePullRequest(github, args);
      case 'github_list_issues':
        return listIssues(github, args);
      case 'github_create_issue':
        return createIssue(github, args);
      default:
        throw new Error(`Unsupported tool: ${name}`);
    }
  };
}
