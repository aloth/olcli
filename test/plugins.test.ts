import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), 'utf-8'));

test('Claude, Cursor, and Codex plugin manifests match package.json version and name', () => {
  const pkg = readJson('package.json');
  const manifests = [
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.cursor-plugin/plugin.json',
    '.cursor-plugin/marketplace.json',
    '.codex-plugin/plugin.json',
  ];

  for (const rel of manifests) {
    const data = readJson(rel);
    assert.equal(data.name, 'olcli', `${rel}: name should be olcli`);
    assert.equal(data.version, pkg.version, `${rel}: version should match package.json`);
    if (Array.isArray(data.plugins)) {
      assert.ok(data.plugins.length >= 1, `${rel}: plugins array should not be empty`);
      for (const entry of data.plugins) {
        assert.equal(entry.version, pkg.version, `${rel}: plugins[].version should match package.json`);
      }
    }
  }
});

test('plugin MCP server entries launch @aloth/olcli olcli-mcp', () => {
  const pkg = readJson('package.json');
  assert.ok(pkg.bin['olcli-mcp'], 'package.json bin must expose olcli-mcp');

  const claude = readJson('.claude-plugin/plugin.json');
  const cursor = readJson('.cursor-plugin/plugin.json');
  const codexPlugin = readJson('.codex-plugin/plugin.json');
  const codexMcp = readJson('.codex-plugin/mcp.json');

  assert.equal(codexPlugin.mcpServers, './.codex-plugin/mcp.json');
  assert.ok(existsSync(join(ROOT, codexPlugin.skills)), 'Codex plugin skills path must exist');

  for (const [label, cfg] of [
    ['claude', claude.mcpServers.overleaf],
    ['cursor', cursor.mcpServers.overleaf],
    ['codex', codexMcp.mcpServers.overleaf],
  ] as const) {
    assert.equal(cfg.command, 'npx', `${label}: command`);
    assert.deepEqual(cfg.args, ['-y', '--package', pkg.name, 'olcli-mcp'], `${label}: args`);
  }
});
