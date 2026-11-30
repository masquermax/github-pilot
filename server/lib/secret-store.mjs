/**
 * Cross-platform persistent credential storage.
 * - On Windows: encrypts payload at rest via Windows DPAPI (CurrentUser scope)
 *   using stdin/stdout piping so secrets never appear in process arguments.
 * - On macOS/Linux: stores JSON with strict 0600 permissions inside a 0700 directory.
 * - Uses atomic temp-file + rename writes and in-memory caching for speed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { redactSecrets } from './redact.mjs';

const DPAPI_ENTROPY = 'github-pilot-credential-store-v1';

/**
 * Resolve a usable plugin data directory, ignoring unexpanded placeholder strings.
 * @param {string | undefined} cliDataDir
 * @returns {string}
 */
export function resolveDataDir(cliDataDir) {
  const candidates = [
    cliDataDir,
    process.env.GITHUB_PILOT_DATA_DIR,
    process.env.PLUGIN_DATA,
  ];
  for (const dir of candidates) {
    if (
      typeof dir === 'string' &&
      dir.trim().length > 0 &&
      !dir.includes('${')
    ) {
      return path.resolve(dir.trim());
    }
  }
  return path.join(os.homedir(), '.github-pilot');
}

/**
 * Run a PowerShell DPAPI protect/unprotect script passing Base64 data via stdin.
 * @param {'protect' | 'unprotect'} mode
 * @param {string} inputBase64
 * @returns {Promise<string>}
 */
function runWindowsDpapi(mode, inputBase64) {
  const psScript =
    mode === 'protect'
      ? [
          'Add-Type -AssemblyName System.Security',
          '$b64 = [Console]::In.ReadToEnd().Trim()',
          '$plain = [Convert]::FromBase64String($b64)',
          `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
          '$cipher = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($cipher))',
        ].join('; ')
      : [
          'Add-Type -AssemblyName System.Security',
          '$b64 = [Console]::In.ReadToEnd().Trim()',
          '$cipher = [Convert]::FromBase64String($b64)',
          `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
          '$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($plain))',
        ].join('; ');

  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              `Windows DPAPI ${mode} failed: ${redactSecrets(stderr || err.message)}`
            )
          );
          return;
        }
        resolve(stdout.trim());
      }
    );
    child.stdin.end(inputBase64, 'utf8');
  });
}

export class SecretStore {
  /**
   * @param {object} [options]
   * @param {string} [options.dataDir]
   * @param {string} [options.fileName]
   * @param {boolean} [options.useDpapi]
   */
  constructor(options = {}) {
    this.dataDir = resolveDataDir(options.dataDir);
    this.filePath = path.join(this.dataDir, options.fileName || 'auth.json');
    this.useDpapi =
      typeof options.useDpapi === 'boolean'
        ? options.useDpapi
        : process.platform === 'win32';
    this._cache = undefined; // undefined = unloaded, null = empty, object = loaded
  }

  /**
   * Ensure directory exists with restricted permissions.
   */
  _ensureDir() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }
  }

  /**
   * Atomically write text to disk with 0600 permissions.
   * @param {string} content
   */
  _atomicWrite(content) {
    this._ensureDir();
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod error on Windows NTFS
    }
  }

  /**
   * Load persisted credentials (cached in memory after first read).
   * @returns {Promise<Record<string, any> | null>}
   */
  async load() {
    if (this._cache !== undefined) {
      return this._cache ? { ...this._cache } : null;
    }

    if (!fs.existsSync(this.filePath)) {
      this._cache = null;
      return null;
    }

    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      this._cache = null;
      return null;
    }

    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      // Corrupted file; treat as unauthenticated rather than crashing server
      this._cache = null;
      return null;
    }

    if (!envelope || typeof envelope !== 'object') {
      this._cache = null;
      return null;
    }

    let payload = null;
    if (envelope.encoding === 'win-dpapi-v1' && typeof envelope.ciphertext === 'string') {
      const plainB64 = await runWindowsDpapi('unprotect', envelope.ciphertext);
      const jsonStr = Buffer.from(plainB64, 'base64').toString('utf8');
      payload = JSON.parse(jsonStr);
    } else if (envelope.encoding === 'file-0600-v1' && envelope.data && typeof envelope.data === 'object') {
      payload = envelope.data;
    } else if (typeof envelope.accessToken === 'string') {
      payload = envelope;
    }

    this._cache = payload;
    return payload ? { ...payload } : null;
  }

  /**
   * Persist credentials securely to disk and update memory cache.
   * @param {Record<string, any>} data
   * @returns {Promise<{ storageMode: string, filePath: string }>}
   */
  async save(data) {
    const cleanData = { ...data };
    const now = new Date().toISOString();
    let envelope;
    let storageMode;

    if (this.useDpapi) {
      try {
        const plainB64 = Buffer.from(JSON.stringify(cleanData), 'utf8').toString('base64');
        const ciphertext = await runWindowsDpapi('protect', plainB64);
        storageMode = 'win-dpapi-v1';
        envelope = {
          version: 1,
          encoding: storageMode,
          updatedAt: now,
          ciphertext,
        };
      } catch (err) {
        // Fallback safely if DPAPI is unavailable in restricted headless contexts
        process.stderr.write(
          `[github-pilot] DPAPI unavailable, falling back to 0600 file storage: ${redactSecrets(err.message)}\n`
        );
        storageMode = 'file-0600-v1';
        envelope = {
          version: 1,
          encoding: storageMode,
          updatedAt: now,
          data: cleanData,
        };
      }
    } else {
      storageMode = 'file-0600-v1';
      envelope = {
        version: 1,
        encoding: storageMode,
        updatedAt: now,
        data: cleanData,
      };
    }

    this._atomicWrite(JSON.stringify(envelope, null, 2));
    this._cache = cleanData;
    return { storageMode, filePath: this.filePath };
  }

  /**
   * Remove stored credentials from disk and memory cache.
   * @returns {Promise<boolean>} true if a stored credential file existed and was removed
   */
  async clear() {
    this._cache = null;
    if (fs.existsSync(this.filePath)) {
      fs.unlinkSync(this.filePath);
      return true;
    }
    return false;
  }

  /**
   * Invalidate in-memory cache so next load reads from disk.
   */
  invalidateCache() {
    this._cache = undefined;
  }
}
