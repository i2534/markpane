import test from 'node:test';
import assert from 'node:assert/strict';
import { hasMathDelimiters } from '../js/deps.js';

test('hasMathDelimiters 识别行内 $...$ 公式', () => {
  assert.equal(hasMathDelimiters('行内 $a+b$ 公式'), true);
  assert.equal(hasMathDelimiters('$x$'), true);
});

test('hasMathDelimiters 识别块级 $$...$$ 公式', () => {
  assert.equal(hasMathDelimiters('$$x^2$$'), true);
  assert.equal(hasMathDelimiters('$$\\frac{a}{b}$$'), true);
});

test('hasMathDelimiters 识别 \\(...\\) 与 \\[...\\] 公式', () => {
  assert.equal(hasMathDelimiters('\\(a\\)'), true);
  assert.equal(hasMathDelimiters('\\[b\\]'), true);
});

test('hasMathDelimiters 纯文本、单个货币符号与空字符串返回 false', () => {
  assert.equal(hasMathDelimiters('普通文本，没有公式'), false);
  assert.equal(hasMathDelimiters('价格是 $100'), false);
  assert.equal(hasMathDelimiters(''), false);
  assert.equal(hasMathDelimiters(null), false);
  assert.equal(hasMathDelimiters(undefined), false);
});

test('hasMathDelimiters 转义的 \\$ 不是分隔符', () => {
  assert.equal(hasMathDelimiters('售价 \\$100'), false);
});
