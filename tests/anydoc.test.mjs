import test from 'node:test';
import assert from 'node:assert/strict';
import { formatForFileName, describeAnyDocError } from '../js/anydoc-loader.js';

test('formatForFileName 为无签名格式 CSV 显式返回 csv，其余交由自动检测', () => {
  assert.equal(formatForFileName('data.csv'), 'csv');
  assert.equal(formatForFileName('DATA.CSV'), 'csv');
  assert.equal(formatForFileName('weird.name.csv'), 'csv');
  assert.equal(formatForFileName('report.docx'), undefined);
  assert.equal(formatForFileName('slides.pdf'), undefined);
  assert.equal(formatForFileName('noext'), undefined);
  assert.equal(formatForFileName(''), undefined);
  assert.equal(formatForFileName('dir.csv/readme'), undefined);
});

test('describeAnyDocError 将 AnyDoc 错误码转换为中文提示', () => {
  assert.equal(describeAnyDocError({ code: 'encrypted' }), '文档已加密或受密码保护，无法转换');
  assert.equal(describeAnyDocError({ code: 'unsupported' }), '不支持的文件格式，或文档内容无法识别');
  assert.equal(describeAnyDocError({ code: 'malformed' }), '文档结构损坏，无法解析');
  assert.match(describeAnyDocError({ code: 'resourceLimit' }), /超出安全限制/);
  assert.equal(describeAnyDocError({ code: 'missingPart' }), '文档缺少必要组成部分，无法转换');
  assert.equal(
    describeAnyDocError({ code: 'needsOcr', pages: [2, 5] }),
    '文档为扫描件或纯图片 PDF，需要 OCR 才能提取文本（第 2、5 页）',
  );
  assert.equal(
    describeAnyDocError({ code: 'needsOcr', pages: [1, 2, 3, 4, 5, 6, 7] }),
    '文档为扫描件或纯图片 PDF，需要 OCR 才能提取文本（第 1、2、3、4、5 页等）',
  );
  assert.equal(describeAnyDocError({ code: 'needsOcr' }), '文档为扫描件或纯图片 PDF，需要 OCR 才能提取文本');
  assert.equal(describeAnyDocError({ message: 'boom' }), '文档转换失败: boom');
  assert.equal(describeAnyDocError(null), '文档转换失败: 未知错误');
});
