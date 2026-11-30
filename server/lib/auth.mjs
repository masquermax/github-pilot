/**
 * GitHub authentication manager supporting:
 * 1. GitHub OAuth Device Flow (RFC 8628, no client_secret required)
 *    - Authorize once in browser, encrypted persistent storage via SecretStore
 *    - Automatic silent refresh via refresh_token when expiring tokens are used
 * 2. Persisted Personal Access Token (saved once, encrypted, never re-pasted)
 * 3. Environment variable fallback (GITHUB_TOKEN / GH_TOKEN)
 * 4. Local GitHub CLI fallback (`gh auth token`, if installed and logged in)
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sleep } from './http-client.mjs';
import { maskToken, redactSecrets } from './redact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_OAUTH_CONFIG_PATH = path.resolve(__dirname, '../../config/oauth.json');

const REFRESH_BUFFER_MS = 5 * 60 * 1000; // Refresh 5 minutes before expiry

export class AuthError extends Error {
  constructor(message, code = 'AUTH_REQUIRED', details = {}) {
    super(redactSecrets(message));
    this.name = 'AuthError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Load bundled OAuth configuration (public clientId, scopes, baseUrl).
 * @param {string} [configPath]
 */
export function loadOAuthConfig(configPath = DEFAULT_OAUTH_CONFIG_PATH) {
  const defaults = {
    clientId: '',
    oauthBaseUrl: 'https://github.com',
    defaultScopes: 'repo read:org',
  };
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return {
        clientId: process.env.GITHUB_PILOT_OAUTH_CLIENT_ID || parsed.clientId || '',
        oauthBaseUrl: (process.env.GITHUB_PILOT_OAUTH_BASE_URL || parsed.oauthBaseUrl || defaults.oauthBaseUrl).replace(/\/+$/, ''),
        defaultScopes: parsed.defaultScopes || defaults.defaultScopes,
      };
    }
  } catch {
    // Fall back to defaults
  }
  return {
    clientId: process.env.GITHUB_PILOT_OAUTH_CLIENT_ID || '',
    oauthBaseUrl: (process.env.GITHUB_PILOT_OAUTH_BASE_URL || defaults.oauthBaseUrl).replace(/\/+$/, ''),
    defaultScopes: defaults.defaultScopes,
  };
}

/**
 * Attempt to read an existing token from local `gh` CLI (if available).
 * @returns {Promise<string | null>}
 */
function readGhCliToken() {
  return new Promise((resolve) => {
    execFile(
      'gh',
      ['auth', 'token'],
      { timeout: 4000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        const token = stdout.trim();
        resolve(token.length > 0 ? token : null);
      }
    );
  });
}

export class AuthManager {
  /**
   * @param {object} options
   * @param {import('./secret-store.mjs').SecretStore} options.store
   * @param {import('./http-client.mjs').ResilientHttpClient} options.http
   * @param {string} [options.apiBaseUrl]
   * @param {string} [options.oauthBaseUrl]
   * @param {string} [options.oauthClientId]
   * @param {string} [options.oauthConfigPath]
   * @param {() => Promise<string | null>} [options.ghTokenReader]
   * @param {() => number} [options.now]
   */
  constructor(options) {
    this.store = options.store;
    this.http = options.http;
    const cfg = loadOAuthConfig(options.oauthConfigPath);
    this.apiBaseUrl = (options.apiBaseUrl || process.env.GITHUB_PILOT_API_URL || 'https://api.github.com').replace(/\/+$/, '');
    this.oauthBaseUrl = (options.oauthBaseUrl || cfg.oauthBaseUrl).replace(/\/+$/, '');
    this.defaultClientId = options.oauthClientId !== undefined ? options.oauthClientId : cfg.clientId;
    this.defaultScopes = cfg.defaultScopes;
    this.ghTokenReader = options.ghTokenReader || readGhCliToken;
    this.now = options.now || (() => Date.now());

    this._pendingDeviceFlow = null;
    this._refreshPromise = null;
    this._ghCache = { checkedAt: 0, token: null };
  }

  /**
   * Verify a GitHub token against GET /user and extract scopes/login.
   * @param {string} token
   */
  async verifyToken(token) {
    const res = await this.http.request({
      method: 'GET',
      url: `${this.apiBaseUrl}/user`,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'github-pilot/1.0.0',
      },
      idempotent: true,
    });

    if (res.status === 401) {
      throw new AuthError('GitHub rejected the token (401 Unauthorized). It may be invalid, expired, or revoked.', 'TOKEN_INVALID');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new AuthError(
        `Unable to verify GitHub token (HTTP ${res.status}): ${redactSecrets(res.data?.message || res.rawText)}`,
        'TOKEN_VERIFY_FAILED'
      );
    }

    const rawScopes = res.headers['x-oauth-scopes'];
    const scopes = typeof rawScopes === 'string' && rawScopes.trim().length > 0
      ? rawScopes.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    return {
      login: res.data?.login || 'unknown',
      name: res.data?.name || null,
      id: res.data?.id || null,
      scopes,
      rateLimitRemaining: res.headers['x-ratelimit-remaining'] ? Number(res.headers['x-ratelimit-remaining']) : null,
      rateLimitLimit: res.headers['x-ratelimit-limit'] ? Number(res.headers['x-ratelimit-limit']) : null,
      rateLimitResetAt: res.headers['x-ratelimit-reset']
        ? new Date(Number(res.headers['x-ratelimit-reset']) * 1000).toISOString()
        : null,
    };
  }

  /**
   * Start GitHub OAuth Device Flow (browser login, no client_secret needed).
   * @param {object} [params]
   * @param {string} [params.clientId]
   * @param {string} [params.scopes]
   */
  async startDeviceLogin(params = {}) {
    const clientId = (params.clientId || this.defaultClientId || '').trim();
    if (!clientId) {
      return {
        status: 'client_id_required',
        message:
          'OAuth Device Flow requires a public GitHub OAuth App Client ID (no client_secret needed). ' +
          'Register a free OAuth App at https://github.com/settings/developers, check "Enable Device Flow", ' +
          'and either pass client_id to github_login_start, put it in config/oauth.json, or set GITHUB_PILOT_OAUTH_CLIENT_ID. ' +
          'Alternatively, you can save a Personal Access Token ONCE via github_auth_save_token (encrypted & persisted permanently).',
        setupSteps: [
          '1. Open https://github.com/settings/developers -> OAuth Apps -> New OAuth App',
          '2. Fill App name (e.g. GitHub Pilot), Homepage URL, and any Callback URL (e.g. http://localhost)',
          '3. Check "Enable Device Flow" and save',
          '4. Copy the public Client ID (NOT secret) into config/oauth.json or pass it to github_login_start',
        ],
      };
    }

    const scopes = (params.scopes || this.defaultScopes).trim();
    const res = await this.http.request({
      method: 'POST',
      url: `${this.oauthBaseUrl}/login/device/code`,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'github-pilot/1.0.0',
      },
      body: {
        client_id: clientId,
        scope: scopes,
      },
      idempotent: true,
    });

    if (res.status < 200 || res.status >= 300 || !res.data?.device_code) {
      const errMsg = res.data?.error_description || res.data?.error || res.rawText || `HTTP ${res.status}`;
      throw new AuthError(
        `Failed to start GitHub OAuth Device Flow: ${errMsg}. Verify that Device Flow is enabled on OAuth App ${clientId}.`,
        'DEVICE_FLOW_START_FAILED'
      );
    }

    const expiresIn = Number(res.data.expires_in) || 900;
    const interval = Math.max(1, Number(res.data.interval) || 5);
    const expiresAt = this.now() + expiresIn * 1000;

    this._pendingDeviceFlow = {
      clientId,
      scopes,
      deviceCode: res.data.device_code,
      userCode: res.data.user_code,
      verificationUri: res.data.verification_uri || `${this.oauthBaseUrl}/login/device`,
      verificationUriComplete: res.data.verification_uri_complete || null,
      intervalSec: interval,
      expiresAt,
    };

    return {
      status: 'pending_user_authorization',
      verificationUrl: this._pendingDeviceFlow.verificationUri,
      verificationUrlComplete: this._pendingDeviceFlow.verificationUriComplete,
      userCode: this._pendingDeviceFlow.userCode,
      expiresInSeconds: expiresIn,
      expiresAt: new Date(expiresAt).toISOString(),
      scopes,
      nextStep:
        `Open ${this._pendingDeviceFlow.verificationUri} in your browser, enter code ${this._pendingDeviceFlow.userCode}, approve access, then call github_login_complete.`,
    };
  }

  /**
   * Poll GitHub OAuth Device Flow until user authorizes, then persist token encrypted.
   * @param {object} [params]
   * @param {number} [params.timeoutSeconds]
   */
  async completeDeviceLogin(params = {}) {
    const flow = this._pendingDeviceFlow;
    if (!flow) {
      throw new AuthError(
        'No pending OAuth Device Flow session. Call github_login_start first.',
        'NO_PENDING_LOGIN'
      );
    }

    const waitMs = Math.min(Math.max(5, Number(params.timeoutSeconds) || 60), 300) * 1000;
    const deadline = Math.min(flow.expiresAt, this.now() + waitMs);
    let intervalSec = flow.intervalSec;

    while (this.now() < deadline) {
      const res = await this.http.request({
        method: 'POST',
        url: `${this.oauthBaseUrl}/login/oauth/access_token`,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': 'github-pilot/1.0.0',
        },
        body: {
          client_id: flow.clientId,
          device_code: flow.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
        idempotent: true,
      });

      const body = res.data || {};
      if (body.access_token) {
        const verified = await this.verifyToken(body.access_token);
        const nowMs = this.now();
        const record = {
          authType: 'oauth_device_flow',
          accessToken: body.access_token,
          refreshToken: body.refresh_token || null,
          tokenType: body.token_type || 'bearer',
          clientId: flow.clientId,
          scopes: body.scope
            ? String(body.scope).split(/[,\s]+/).filter(Boolean)
            : verified.scopes,
          login: verified.login,
          name: verified.name,
          expiresAt: body.expires_in ? nowMs + Number(body.expires_in) * 1000 : null,
          refreshTokenExpiresAt: body.refresh_token_expires_in
            ? nowMs + Number(body.refresh_token_expires_in) * 1000
            : null,
          savedAt: new Date(nowMs).toISOString(),
        };
        const saved = await this.store.save(record);
        this._pendingDeviceFlow = null;

        return {
          status: 'authenticated',
          login: record.login,
          authType: record.authType,
          scopes: record.scopes,
          persistent: true,
          autoRefreshEnabled: Boolean(record.refreshToken),
          tokenExpiresAt: record.expiresAt ? new Date(record.expiresAt).toISOString() : 'never (until revoked or 1yr unused)',
          storageMode: saved.storageMode,
          tokenMask: maskToken(record.accessToken),
        };
      }

      if (body.error === 'authorization_pending') {
        const remaining = deadline - this.now();
        if (remaining <= 0) break;
        await sleep(Math.min(intervalSec * 1000, remaining));
        continue;
      }

      if (body.error === 'slow_down') {
        intervalSec = Number(body.interval) || intervalSec + 5;
        flow.intervalSec = intervalSec;
        const remaining = deadline - this.now();
        if (remaining <= 0) break;
        await sleep(Math.min(intervalSec * 1000, remaining));
        continue;
      }

      if (body.error === 'expired_token') {
        this._pendingDeviceFlow = null;
        throw new AuthError(
          'Device authorization code expired. Call github_login_start to get a fresh code.',
          'DEVICE_CODE_EXPIRED'
        );
      }

      if (body.error === 'access_denied') {
        this._pendingDeviceFlow = null;
        throw new AuthError(
          'GitHub authorization was cancelled/denied by the user.',
          'ACCESS_DENIED'
        );
      }

      throw new AuthError(
        `OAuth Device Flow polling error: ${body.error_description || body.error || `HTTP ${res.status}`}`,
        'DEVICE_FLOW_POLL_ERROR'
      );
    }

    if (this.now() >= flow.expiresAt) {
      this._pendingDeviceFlow = null;
      throw new AuthError(
        'Device authorization code expired before approval. Call github_login_start to generate a new code.',
        'DEVICE_CODE_EXPIRED'
      );
    }

    return {
      status: 'pending_user_authorization',
      verificationUrl: flow.verificationUri,
      userCode: flow.userCode,
      expiresAt: new Date(flow.expiresAt).toISOString(),
      message:
        `Still waiting for browser approval for code ${flow.userCode} at ${flow.verificationUri}. Complete approval in browser and call github_login_complete again.`,
    };
  }

  /**
   * Silently refresh an expiring OAuth access token using refresh_token (single-flight).
   * @param {Record<string, any>} stored
   * @returns {Promise<Record<string, any>>}
   */
  async refreshAccessToken(stored) {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    if (!stored?.refreshToken || !stored?.clientId) {
      throw new AuthError(
        'Access token expired and no refresh_token is available. Please run github_login_start to re-authorize.',
        'REFRESH_UNAVAILABLE'
      );
    }

    this._refreshPromise = (async () => {
      const res = await this.http.request({
        method: 'POST',
        url: `${this.oauthBaseUrl}/login/oauth/access_token`,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': 'github-pilot/1.0.0',
        },
        body: {
          client_id: stored.clientId,
          grant_type: 'refresh_token',
          refresh_token: stored.refreshToken,
        },
        idempotent: true,
      });

      const body = res.data || {};
      if (!body.access_token) {
        throw new AuthError(
          `Failed to silently refresh GitHub token: ${body.error_description || body.error || `HTTP ${res.status}`}. Please re-login with github_login_start.`,
          'TOKEN_REFRESH_FAILED'
        );
      }

      const nowMs = this.now();
      const updated = {
        ...stored,
        accessToken: body.access_token,
        refreshToken: body.refresh_token || stored.refreshToken,
        expiresAt: body.expires_in ? nowMs + Number(body.expires_in) * 1000 : null,
        refreshTokenExpiresAt: body.refresh_token_expires_in
          ? nowMs + Number(body.refresh_token_expires_in) * 1000
          : stored.refreshTokenExpiresAt || null,
        refreshedAt: new Date(nowMs).toISOString(),
      };
      await this.store.save(updated);
      return updated;
    })();

    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  /**
   * Validate and permanently save a GitHub Personal Access Token (encrypted via SecretStore).
   * @param {string} token
   */
  async savePersonalToken(token) {
    const trimmed = typeof token === 'string' ? token.trim() : '';
    if (!trimmed) {
      throw new AuthError('Token must be a non-empty string.', 'INVALID_INPUT');
    }

    const verified = await this.verifyToken(trimmed);
    const nowMs = this.now();
    const record = {
      authType: 'personal_access_token',
      accessToken: trimmed,
      refreshToken: null,
      clientId: null,
      scopes: verified.scopes,
      login: verified.login,
      name: verified.name,
      expiresAt: null,
      savedAt: new Date(nowMs).toISOString(),
    };

    const saved = await this.store.save(record);
    return {
      status: 'authenticated',
      login: verified.login,
      authType: record.authType,
      scopes: verified.scopes,
      persistent: true,
      storageMode: saved.storageMode,
      tokenMask: maskToken(trimmed),
      note: 'Token verified and saved securely. You will not need to paste it again.',
    };
  }

  /**
   * Resolve the best available GitHub access token, silently refreshing if needed.
   * @param {object} [options]
   * @param {boolean} [options.forceRefresh]
   * @returns {Promise<{ token: string, source: string, canRefresh: boolean, stored?: Record<string, any> }>}
   */
  async getToken(options = {}) {
    const stored = await this.store.load();
    if (stored && stored.accessToken) {
      const needsRefresh =
        Boolean(options.forceRefresh) ||
        (typeof stored.expiresAt === 'number' && this.now() >= stored.expiresAt - REFRESH_BUFFER_MS);

      if (needsRefresh) {
        if (stored.refreshToken && stored.clientId) {
          const updated = await this.refreshAccessToken(stored);
          return {
            token: updated.accessToken,
            source: updated.authType || 'stored_oauth',
            canRefresh: Boolean(updated.refreshToken),
            stored: updated,
          };
        }
        if (typeof stored.expiresAt === 'number' && this.now() >= stored.expiresAt) {
          throw new AuthError(
            'Stored GitHub token has expired and has no refresh token. Run github_login_start to re-authorize.',
            'TOKEN_EXPIRED'
          );
        }
      }

      return {
        token: stored.accessToken,
        source: stored.authType || 'stored',
        canRefresh: Boolean(stored.refreshToken && stored.clientId),
        stored,
      };
    }

    const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
    if (envToken) {
      return {
        token: envToken,
        source: 'environment_variable',
        canRefresh: false,
      };
    }

    // Fallback to local `gh` CLI (cached 5 minutes)
    if (this.now() - this._ghCache.checkedAt > 5 * 60 * 1000) {
      this._ghCache = {
        checkedAt: this.now(),
        token: await this.ghTokenReader(),
      };
    }
    if (this._ghCache.token) {
      return {
        token: this._ghCache.token,
        source: 'gh_cli',
        canRefresh: false,
      };
    }

    throw new AuthError(
      'Not authenticated with GitHub. Run github_login_start for browser OAuth authorization (authorize once, persisted permanently), or save a PAT once via github_auth_save_token.',
      'AUTH_REQUIRED'
    );
  }

  /**
   * Inspect current authentication state and live GitHub API connectivity.
   */
  async getStatus() {
    let resolved;
    try {
      resolved = await this.getToken();
    } catch (err) {
      return {
        authenticated: false,
        oauthClientConfigured: Boolean(this.defaultClientId),
        pendingDeviceLogin: this._pendingDeviceFlow
          ? {
              userCode: this._pendingDeviceFlow.userCode,
              verificationUrl: this._pendingDeviceFlow.verificationUri,
              expiresAt: new Date(this._pendingDeviceFlow.expiresAt).toISOString(),
            }
          : null,
        message: err.message,
      };
    }

    const live = await this.verifyToken(resolved.token);
    return {
      authenticated: true,
      login: live.login,
      name: live.name,
      source: resolved.source,
      tokenMask: maskToken(resolved.token),
      scopes: live.scopes.length > 0 ? live.scopes : resolved.stored?.scopes || [],
      autoRefreshEnabled: resolved.canRefresh,
      tokenExpiresAt: resolved.stored?.expiresAt
        ? new Date(resolved.stored.expiresAt).toISOString()
        : 'none / managed externally',
      rateLimit: {
        remaining: live.rateLimitRemaining,
        limit: live.rateLimitLimit,
        resetAt: live.rateLimitResetAt,
      },
      dataDir: this.store.dataDir,
    };
  }

  /**
   * Clear persisted credentials.
   */
  async logout() {
    this._pendingDeviceFlow = null;
    this._ghCache = { checkedAt: 0, token: null };
    const removed = await this.store.clear();
    return {
      loggedOut: true,
      removedStoredCredentials: removed,
      note: removed
        ? 'Stored GitHub credentials have been deleted from this machine.'
        : 'No stored credential file was present.',
    };
  }
}
