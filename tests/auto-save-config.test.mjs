import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../js/config.js';

test('自动保存配置：存储键与防抖毫秒', () => {
  assert.equal(CONFIG.AUTO_SAVE_STORAGE_KEY, 'md-renderer-auto-save');
  assert.equal(CONFIG.AUTO_SAVE_DEBOUNCE_MS, 1500);
});

test('版本号：APP_VERSION 为合法 SemVer', () => {
  assert.match(CONFIG.APP_VERSION, /^\d+\.\d+\.\d+/);
});
