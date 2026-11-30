/**
 * High-reliability GitHub REST API client.
 * - Automatic auth injection + single-retry silent token refresh on 401
 * - Parses X-Accepted-GitHub-Permissions, X-OAuth-Scopes, and rate-limit headers
 *   to give clear, actionable error diagnostics instead of cryptic 403/404/409 errors
 * - Always redacts secrets before surfacing error text
 */

import { redactSecrets } from './redact.mjs';

export class GitHubApiError extends Error {
  /**
   * @param {object} info
   */
  constructor(info) {
    super(redactSecrets(info.message));
    this.name = 'GitHubApiError';
    this.status = info.status;
    this.method = info.method;
    this.path = info.path;
    this.githubMessage = redactSecrets(info.githubMessage || '');
    this.acceptedPermissions = info.acceptedPermissions || null;
    this.currentScopes = info.currentScopes || null;
    this.hint = info.hint || null;
    this.documentationUrl = info.documentationUrl || null;
    this.attempts = info.attempts || 1;
  }

  toJSON() {
    return {
      error: this.name,
      status: this.status,
      method: this.method,
      path: this.path,
      message: this.message,
      acceptedPermissions: this.acceptedPermissions,
      currentScopes: this.currentScopes,
      hint: this.hint,
      attempts: this.attempts,
    };
  }
}

/**
 * Encode a Git ref/branch path while keeping slash separators intact.
 * Example: "feat/my branch#1" -> "feat/my%20branch%231"
 * @param {string} refPath
 * @returns {string}
 */
export function encodeGitRefPath(refPath) {
  return String(refPath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Encode a repository file path per path segment.
 * @param {string} filePath
 * @returns {string}
 */
export function encodeRepoPath(filePath) {
  return String(filePath)
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Build a human-actionable GitHubApiError from an HTTP response.
 */
function buildGitHubError(method, apiPath, res) {
  const data = res.data && typeof res.data === 'object' ? res.data : {};
  const ghMsg = data.message || res.rawText || `HTTP ${res.status}`;
  const acceptedPermissions = res.headers['x-accepted-github-permissions'] || null;
  const currentScopes = res.headers['x-oauth-scopes'] || null;
  const rateRemaining = res.headers['x-ratelimit-remaining'];
  const rateReset = res.headers['x-ratelimit-reset'];

  let hint = null;
  if (res.status === 401) {
    hint = 'Token is invalid, expired, or revoked. Run github_auth_status or re-authorize via github_login_start.';
  } else if (res.status === 403 && rateRemaining === '0') {
    const resetTime = rateReset ? new Date(Number(rateReset) * 1000).toISOString() : 'soon';
    hint = `GitHub API rate limit exhausted. Quota resets at ${resetTime}.`;
  } else if (res.status === 403) {
    const parts = [];
    if (acceptedPermissions) {
      parts.push(`Required permission(s): ${acceptedPermissions}`);
    }
    if (currentScopes !== null) {
      parts.push(`Current token scopes: ${currentScopes || '(fine-grained PAT or none)'}`);
    }
    if (/workflow/i.test(ghMsg)) {
      parts.push('Modifying .github/workflows/* requires the `workflow` scope (or Actions/Workflows write permission).');
    }
    parts.push('Check repository access, branch protection rules, or re-authorize with sufficient scopes.');
    hint = parts.join(' | ');
  } else if (res.status === 404) {
    hint =
      'Resource not found on GitHub, OR your current token does not have access to this private repository/branch.';
  } else if (res.status === 409) {
    hint =
      'Conflict detected (branch HEAD moved or empty repository). Fetch the latest branch SHA and retry.';
  } else if (res.status === 422) {
    const detailErrors = Array.isArray(data.errors)
      ? data.errors.map((e) => e.message || JSON.stringify(e)).join('; ')
      : '';
    hint = detailErrors
      ? `Validation/Fast-forward error: ${detailErrors}`
      : 'GitHub rejected the request (422). Common causes: non-fast-forward update, branch already exists, or protected branch ruleset.';
  }

  const fullMessage = `GitHub API ${method} ${apiPath} failed (${res.status}): ${ghMsg}${hint ? ` — ${hint}` : ''}`;

  return new GitHubApiError({
    status: res.status,
    method,
    path: apiPath,
    message: fullMessage,
    githubMessage: ghMsg,
    acceptedPermissions,
    currentScopes,
    hint,
    documentationUrl: data.documentation_url || null,
    attempts: res.attempts,
  });
}

export class GitHubClient {
  /**
   * @param {object} options
   * @param {import('./auth.mjs').AuthManager} options.auth
   * @param {import('./http-client.mjs').ResilientHttpClient} options.http
   * @param {string} [options.apiBaseUrl]
   */
  constructor(options) {
    this.auth = options.auth;
    this.http = options.http;
    this.apiBaseUrl = (options.apiBaseUrl || options.auth.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
  }

  /**
   * Execute an authenticated GitHub REST API request.
   * Automatically attempts one silent OAuth refresh if a 401 occurs and a refresh_token exists.
   *
   * @param {string} method
   * @param {string} apiPath e.g. "/repos/owner/repo"
   * @param {object} [options]
   * @param {any} [options.body]
   * @param {Record<string, string | number | boolean | undefined>} [options.query]
   * @param {boolean} [options.idempotent]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRetries]
   * @param {boolean} [options.allowNotFound] Return { notFound: true, status: 404 } instead of throwing
   */
  async request(method, apiPath, options = {}) {
    const upperMethod = method.toUpperCase();
    const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    let fullUrl = `${this.apiBaseUrl}${cleanPath}`;

    if (options.query && typeof options.query === 'object') {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null && v !== '') {
          qs.set(k, String(v));
        }
      }
      const queryStr = qs.toString();
      if (queryStr) {
        fullUrl += (fullUrl.includes('?') ? '&' : '?') + queryStr;
      }
    }

    let authInfo = await this.auth.getToken();

    const doRequest = (token) =>
      this.http.request({
        method: upperMethod,
        url: fullUrl,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'github-pilot/1.0.0',
        },
        body: options.body,
        idempotent: options.idempotent,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

    let res = await doRequest(authInfo.token);

    // If 401 and we have an OAuth refresh token, silently refresh once and retry
    if (res.status === 401 && authInfo.canRefresh) {
      authInfo = await this.auth.getToken({ forceRefresh: true });
      res = await doRequest(authInfo.token);
    }

    if (res.status === 404 && options.allowNotFound) {
      return {
        notFound: true,
        status: 404,
        headers: res.headers,
        data: null,
        attempts: res.attempts,
        durationMs: res.durationMs,
      };
    }

    if (res.status < 200 || res.status >= 300) {
      throw buildGitHubError(upperMethod, cleanPath, res);
    }

    return {
      notFound: false,
      status: res.status,
      headers: res.headers,
      data: res.data,
      attempts: res.attempts,
      durationMs: res.durationMs,
    };
  }
}
