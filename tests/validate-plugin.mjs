/**
 * Strict Antigravity plugin structure & manifest validator.
 * Mirrors `agy plugin validate --strict` checks plus secret-leak scanning.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const ALLOWED_MANIFEST_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

const ALLOWED_MCP_SERVER_KEYS = new Set([
  'command',
  'args',
  'env',
  'cwd',
  'url',
  'serverUrl',
  'headers',
  'disabled',
  'variables',
]);

const FORBIDDEN_NAME_PREFIXES = ['antigravity', 'gemini', 'claude', 'cursor'];
const ALLOWED_LOGO_EXTS = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp']);

// 1. Validate plugin.json
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
for (const key of Object.keys(manifest)) {
  assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `Unknown top-level field in plugin.json: ${key}`);
}
assert.match(manifest.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'plugin.json name must be lowercase kebab-case');
for (const prefix of FORBIDDEN_NAME_PREFIXES) {
  assert.equal(manifest.name.startsWith(prefix), false, `plugin.json name must not start with "${prefix}"`);
}
assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'plugin.json version must be semver');
assert.ok(typeof manifest.displayName === 'string' && manifest.displayName.trim().length > 0);
assert.ok(typeof manifest.description === 'string' && manifest.description.trim().length >= 20);
assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length === 3, 'suggestedPrompts should have exactly 3 items');
for (const p of manifest.suggestedPrompts) {
  assert.ok(typeof p === 'string' && p.trim().length > 0);
}

// 2. Validate logo asset
assert.ok(typeof manifest.logo === 'string' && !manifest.logo.startsWith('http') && !path.isAbsolute(manifest.logo));
const logoPath = path.join(ROOT, manifest.logo);
assert.ok(fs.existsSync(logoPath), `Logo file missing: ${manifest.logo}`);
assert.ok(ALLOWED_LOGO_EXTS.has(path.extname(logoPath).toLowerCase()), 'Invalid logo extension');

// 3. Validate mcp_config.json
const mcpConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp_config.json'), 'utf8'));
assert.ok(mcpConfig.mcpServers && typeof mcpConfig.mcpServers === 'object');
for (const [serverName, cfg] of Object.entries(mcpConfig.mcpServers)) {
  assert.ok(serverName.startsWith(manifest.name), `MCP server "${serverName}" should be prefixed with plugin name "${manifest.name}"`);
  for (const key of Object.keys(cfg)) {
    assert.ok(ALLOWED_MCP_SERVER_KEYS.has(key), `Unknown key "${key}" in mcpServers.${serverName}`);
  }
  if (Array.isArray(cfg.args)) {
    for (const arg of cfg.args) {
      if (typeof arg === 'string' && arg.startsWith('${PLUGIN_ROOT}/')) {
        const rel = arg.slice('${PLUGIN_ROOT}/'.length);
        assert.ok(fs.existsSync(path.join(ROOT, rel)), `Referenced ${arg} does not exist`);
      }
    }
  }
  if (cfg.env && typeof cfg.env === 'object') {
    for (const val of Object.values(cfg.env)) {
      assert.equal(val === '${PLUGIN_ROOT}' || val === '${PLUGIN_DATA}', false, 'Do not duplicate PLUGIN_ROOT/PLUGIN_DATA in env');
    }
  }
}

// 4. Validate skills/*/SKILL.md
const skillsDir = path.join(ROOT, 'skills');
const skillFolders = fs.readdirSync(skillsDir).filter((d) => fs.statSync(path.join(skillsDir, d)).isDirectory());
assert.ok(skillFolders.length >= 1, 'Expected at least 1 skill');
for (const folder of skillFolders) {
  const skillMdPath = path.join(skillsDir, folder, 'SKILL.md');
  assert.ok(fs.existsSync(skillMdPath), `Missing SKILL.md in skills/${folder}`);
  const text = fs.readFileSync(skillMdPath, 'utf8');
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fmMatch, `skills/${folder}/SKILL.md missing YAML frontmatter`);
  const nameMatch = fmMatch[1].match(/^name:\s*(.+)$/m);
  const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
  assert.ok(nameMatch && nameMatch[1].trim() === folder, `skills/${folder}/SKILL.md frontmatter name must match folder name`);
  assert.ok(descMatch && descMatch[1].trim().length > 10, `skills/${folder}/SKILL.md frontmatter description must be non-empty`);
}

// 5. Validate rules/AGENTS.md (no frontmatter, <= 24 KB)
const rulesPath = path.join(ROOT, 'rules', 'AGENTS.md');
assert.ok(fs.existsSync(rulesPath), 'Missing rules/AGENTS.md');
const rulesText = fs.readFileSync(rulesPath, 'utf8');
assert.equal(rulesText.startsWith('---'), false, 'Plugin rules/AGENTS.md must not include frontmatter');
assert.ok(Buffer.byteLength(rulesText, 'utf8') <= 24 * 1024, 'rules/AGENTS.md exceeds 24 KB cap');

// 6. Validate README.md, LICENSE, config/oauth.json
assert.ok(fs.existsSync(path.join(ROOT, 'README.md')));
assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')));
const oauthCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'oauth.json'), 'utf8'));
assert.equal(typeof oauthCfg.clientId, 'string');

// 7. Scan non-test files for accidental real secrets
const SECRET_SCAN = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/;
function scanDir(dir) {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === 'tests' || entry === 'node_modules' || entry === '.git') continue;
    const full = path.join(dir, entry);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      scanDir(full);
    } else {
      const content = fs.readFileSync(full, 'utf8');
      assert.equal(SECRET_SCAN.test(content), false, `Potential secret detected in ${full}`);
    }
  }
}
scanDir(ROOT);

console.log('PASS  Strict Antigravity plugin validation (0 errors, 0 warnings)');
