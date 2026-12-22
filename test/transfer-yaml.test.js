'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { readConcurrency, setConcurrency } = require('../transfer-yaml')

const key = 'ai.storyboard.transfer.concurrency'

test('嵌套、点分和混合写法只替换目标数字，保留引号、注释、换行及其他字段', () => {
  const fixtures = [
    '\uFEFF# 配置\r\nai:\r\n  storyboard:\r\n    transfer:\r\n      concurrency:  31  # 保留\r\n      enabled: true\r\n',
    '---\n"' + key + '": "31" # 说明\n...\n',
    "ai.storyboard:\n  'transfer.concurrency': '31'",
    'ai: {storyboard.transfer: {concurrency: 31, enabled: false}, name: demo}\n',
    'ai:\n    storyboard.transfer:\n        concurrency: 31\n    concurrency: 20\n',
    'other:\n  ' + key + ': 20\ntext: |\n  concurrency: 20\n' + key + ': 31\n'
  ]
  for (const source of fixtures) {
    assert.equal(readConcurrency(source), 31)
    assert.equal(setConcurrency(source, 31), source)
    const updated = setConcurrency(source, 2147483647)
    assert.equal(updated, source.replace('31', '2147483647'))
    assert.equal(readConcurrency(updated), 2147483647)
  }
})

test('缺项时在最深的已有映射补齐，不覆盖默认值之外的字段', () => {
  const fixtures = [
    ['', key + ': 1\n'],
    ['# header\n', '# header\n' + key + ': 1\n'],
    ['---\r\n...\r\n', '---\r\n' + key + ': 1\r\n...\r\n'],
    ['\uFEFFother: 20', '\uFEFFother: 20\n' + key + ': 1'],
    ['ai:\r\n    name: demo\r\n# 服务\r\nx: 0\r\n', 'ai:\r\n    name: demo\r\n    storyboard.transfer.concurrency: 1\r\n# 服务\r\nx: 0\r\n'],
    ['ai.storyboard.transfer:\n  enabled: true # retain', 'ai.storyboard.transfer:\n  enabled: true # retain\n  concurrency: 1'],
    ['ai:\r\n  foo:\r\nother: 20\r\n', 'ai:\r\n  foo:\r\n  storyboard.transfer.concurrency: 1\r\nother: 20\r\n'],
    ['ai.storyboard: {}', 'ai.storyboard: {transfer.concurrency: 1}'],
    ['ai: {storyboard.transfer: {enabled: false}}', 'ai: {storyboard.transfer: {concurrency: 1, enabled: false}}'],
    ['other: |\n  ' + key + ': 20\n', 'other: |\n  ' + key + ': 20\n' + key + ': 1\n']
  ]
  for (const [source, expected] of fixtures) {
    assert.equal(readConcurrency(source), null)
    const updated = setConcurrency(source, 1)
    assert.equal(updated, expected)
    assert.equal(readConcurrency(updated), 1)
    assert.equal(setConcurrency(updated, 2), expected.replace(': 1', ': 2'))
  }
})

test('拒绝多文档、冲突、锚点和歧义配置，异常中没有配置内容', () => {
  const fixtures = [
    '---\n' + key + ': 20\n---\nx: 1',
    key + ': 2\n' + key + ': 2',
    key + ': 2\nai:\n  storyboard.transfer.concurrency: 3',
    key + ': 2\nai.storyboard: 10',
    'ai: null',
    '""',
    'ai.storyboard.transfer: [one, two]',
    'ai: &base\n  storyboard.transfer.concurrency: 2\ncopy: *base',
    'ai: {<<: {storyboard.transfer.concurrency: 3}}',
    'ai.storyboard.transfer.CONCURRENCY: 3',
    key + '.extra: 2',
    'other: [SENSITIVE',
    ...['', 'null', '0', '-1', '1.5', 'true', '"2.0"', '010', '2147483648', '[20]', '${VALUE:20}', '|\n  20'].map(value => key + ': ' + value)
  ]
  for (const fixture of fixtures) {
    const source = '# SENSITIVE\n' + fixture
    for (const fn of [readConcurrency, setConcurrency]) {
      assert.throws(() => fn(source, 3), err => {
        assert.match(err.message, /YAML/)
        assert.doesNotMatch(err.stack, /SENSITIVE/)
        return true
      }, fixture)
    }
  }
})

test('只接受 Java int 范围内的正整数', () => {
  for (const number of [0, -1, 1.1, 2147483648, NaN, Infinity, true, '2', null, undefined]) {
    assert.throws(() => setConcurrency(key + ': 20', number), /整数/)
  }
})
