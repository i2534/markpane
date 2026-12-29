import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../js/config.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const swSource = readFileSync(join(root, 'sw.js'), 'utf8');

function extractCacheVersion(source) {
  const match = source.match(/const\s+CACHE_VERSION\s*=\s*'([^']+)'/);
  assert.ok(match, 'sw.js 应声明 CACHE_VERSION');
  return match[1];
}

function extractCoreAssets(source) {
  const match = source.match(/const\s+CORE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(match, 'sw.js 应声明 CORE_ASSETS 数组');
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('sw.js 的 CACHE_VERSION 与 CONFIG.APP_VERSION 完全一致', () => {
  assert.equal(extractCacheVersion(swSource), CONFIG.APP_VERSION);
});

test('CORE_ASSETS 中列出的每一个相对路径在磁盘上真实存在', () => {
  const assets = extractCoreAssets(swSource);
  assert.ok(assets.length > 0, 'CORE_ASSETS 不应为空');
  for (const asset of assets) {
    // './' 对应入口 index.html，其余相对路径直接对应磁盘文件。
    const rel = asset === './' ? 'index.html' : asset.replace(/^\.\//, '');
    assert.ok(existsSync(join(root, rel)), `CORE_ASSETS 中的 ${asset} 应在磁盘上存在（对应 ${rel}）`);
  }
});

test('CORE_ASSETS 不包含重型按需库', () => {
  const joined = extractCoreAssets(swSource).join('\n');
  for (const heavy of ['mermaid.min.js', 'anydoc_wasm_bg.wasm', 'katex.min.js']) {
    assert.ok(!joined.includes(heavy), `CORE_ASSETS 不应预缓存重型按需库 ${heavy}`);
  }
});
