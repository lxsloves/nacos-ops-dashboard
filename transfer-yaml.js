'use strict'

const { parseDocument, visit, isAlias, isMap, isScalar } = require('yaml')

const target = 'ai.storyboard.transfer.concurrency'

function validConcurrency(value) {
  return Number.isInteger(value) && value > 0 && value <= 2147483647
}

function invalidConfig() {
  throw new Error('无法安全识别转存并发配置，请检查 YAML 格式、重复字段及并发值')
}

function inspect(source) {
  try {
    const doc = parseDocument(source, { prettyErrors: false })
    if (doc.errors.length || doc.warnings.length) invalidConfig()
    visit(doc, {
      Node(_, node) {
        if (node.anchor || isAlias(node)) invalidConfig()
      },
      Pair(_, { key }) {
        if (!isScalar(key) || key.value === '<<') invalidConfig()
      }
    })

    const root = doc.contents
    if (!root || (isScalar(root) && root.type === 'PLAIN' && root.source === '')) {
      return { value: null, remaining: target }
    }
    if (!isMap(root)) invalidConfig()

    let location = { value: null, map: root, remaining: target }
    const seen = new Set()
    function scan(map, prefix) {
      for (const { key, value } of map.items) {
        const path = prefix + key.value
        // Spring 可将大小写、连字符等不同拼写绑定到同一属性，遇到歧义时拒绝写入。
        const normalized = path.toLowerCase().replace(/[-_\s]/g, '')
        if (normalized.startsWith(target + '.')) invalidConfig()
        if (normalized !== target && !target.startsWith(normalized + '.')) continue
        if (path !== normalized || seen.has(path)) invalidConfig()
        seen.add(path)
        if (path !== target) {
          if (!isMap(value)) invalidConfig()
          const remaining = target.slice(path.length + 1)
          if (location.value === null && remaining.length < location.remaining.length) {
            location = { value: null, map: value, remaining }
          }
          scan(value, path + '.')
          continue
        }
        if (!isScalar(value)) invalidConfig()
        const [start, end] = value.range
        const match = /^(['"]?)([1-9]\d*)\1$/.exec(source.slice(start, end))
        if (!match || !validConcurrency(Number(match[2]))) invalidConfig()
        location = { value: Number(match[2]), start: start + match[1].length, end: end - match[1].length }
      }
    }
    scan(root, '')
    return location
  } catch {
    // YAML 解析器的异常可能携带原文，禁止透传到浏览器或审计日志。
    invalidConfig()
  }
}

function readConcurrency(source) {
  return inspect(source).value
}

function insert(source, map, entry) {
  if (map?.flow) {
    const offset = map.range[0] + 1
    return source.slice(0, offset) + entry + (map.items.length ? ', ' : '') + source.slice(offset)
  }
  const newline = source.match(/\r?\n/)?.[0] || '\n'
  const start = map?.range[0] || 0
  const indent = source.slice(source.lastIndexOf('\n', start - 1) + 1, start).replace(/^\uFEFF/, '')
  if (!/^ *$/.test(indent)) invalidConfig()
  const offset = map?.range[1] ?? source.match(/^\.\.\.(?=\s|$)/m)?.index ?? source.length
  const before = source.slice(0, offset)
  const after = source.slice(offset)
  // 空值字段的 range 有时止于冒号，原有换行可直接留在新字段后。
  if (before && before !== '\uFEFF' && !before.endsWith('\n')) {
    return before + newline + indent + entry + after
  }
  return before + indent + entry + newline + after
}

function setConcurrency(source, number) {
  if (!validConcurrency(number)) throw new Error('转存并发必须为 1 到 2147483647 的整数')
  const { value, start, end, map, remaining } = inspect(source)
  const result = value === null
    ? insert(source, map, remaining + ': ' + number)
    : source.slice(0, start) + number + source.slice(end)
  if (readConcurrency(result) !== number) invalidConfig()
  return result
}

module.exports = { readConcurrency, setConcurrency }
