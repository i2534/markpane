import test from 'node:test';
import assert from 'node:assert/strict';
import { slugifyHeading } from '../js/toc.js';

test('slugifyHeading 保留中文并小写化', () => {
  assert.equal(slugifyHeading('你好世界'), '你好世界');
  assert.equal(slugifyHeading('Hello World'), 'hello-world');
  assert.equal(slugifyHeading('中文 Title 混合'), '中文-title-混合');
});

test('slugifyHeading 清洗特殊字符与控制字符', () => {
  assert.equal(slugifyHeading('A & B: C?'), 'a-&-b:-c');
  assert.equal(slugifyHeading('foo#bar %baz+qux'), 'foo-bar-baz-qux');
  assert.equal(slugifyHeading('a<b>c'), 'a-b-c');
  assert.equal(slugifyHeading('a\x00\x1fb'), 'a-b');
  assert.equal(slugifyHeading('  前后空格  '), '前后空格');
  assert.equal(slugifyHeading('a   b'), 'a-b');
});

test('slugifyHeading 空标题/纯符号回退为空字符串（调用方回退 heading-i）', () => {
  assert.equal(slugifyHeading(''), '');
  assert.equal(slugifyHeading('   '), '');
  assert.equal(slugifyHeading('???'), '');
  assert.equal(slugifyHeading('---'), '');
  assert.equal(slugifyHeading(null), '');
  assert.equal(slugifyHeading(undefined), '');
});
