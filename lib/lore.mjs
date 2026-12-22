/* 世界书（lorebook）：条目归一化、关键词命中与预算裁剪。
 *
 * 条目沿用 SillyTavern 语义：主关键词命中即激活，`selective` 时次要关键词必须同时命中，
 * `constant` 无条件注入，`order` 决定插入顺序。命中后的条目正文可以再激活其它条目
 * （递归深度默认 2，与上游世界书一致），超预算时按 order 从后往前裁剪。
 */

import { randomId } from './store.mjs'

export function emptyLorebook(name = '世界书') {
  return { version: 1, id: randomId('lore'), name, entries: [] }
}

function toStrArr(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()) : []
}

export function normalizeLoreEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const content = typeof entry.content === 'string' ? entry.content.trim() : ''
  if (!content) return null
  const keys = toStrArr(entry.keys)
  const secondaryKeys = toStrArr(entry.secondaryKeys)
  return {
    id: typeof entry.id === 'string' && entry.id ? entry.id : randomId('lore-entry'),
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : keys[0] || '未命名条目',
    keys,
    secondaryKeys,
    content,
    enabled: entry.enabled !== false,
    constant: entry.constant === true,
    selective: entry.selective === true || secondaryKeys.length > 0,
    order: Number.isFinite(entry.order) ? entry.order : 100,
  }
}

export function normalizeLorebook(document, fallbackName = '世界书') {
  const base = emptyLorebook(fallbackName)
  if (!document || typeof document !== 'object') return base
  const entries = Array.isArray(document.entries) ? document.entries.map(normalizeLoreEntry).filter(Boolean) : []
  return {
    version: 1,
    id: typeof document.id === 'string' && document.id ? document.id : base.id,
    name: typeof document.name === 'string' && document.name.trim() ? document.name.trim() : fallbackName,
    entries: entries.sort((a, b) => a.order - b.order),
  }
}

function hit(haystack, needle) {
  const target = needle.trim()
  if (!target) return false
  return haystack.includes(target.normalize('NFKC').toLowerCase())
}

/**
 * 按文本命中世界书条目。返回 { activated, truncated, scanned }：
 * activated 为按 order 排好、预算内的条目；truncated 为因预算被裁掉的条数。
 */
export function matchLorebook(document, text, { depth = 2, budgetChars = 2000, includeConstant = true } = {}) {
  const book = normalizeLorebook(document)
  const haystack = String(text ?? '').normalize('NFKC').toLowerCase()
  const active = new Set()
  const activate = (entry) => {
    if (active.has(entry.id)) return false
    active.add(entry.id)
    return true
  }
  for (const entry of book.entries) {
    if (!entry.enabled) continue
    if (entry.constant) activate(entry)
    else if (entry.keys.some((key) => hit(haystack, key))) {
      if (!entry.selective || entry.secondaryKeys.some((key) => hit(haystack, key))) activate(entry)
    }
  }
  let scanText = haystack
  for (let round = 0; round < Math.max(0, depth - 1); round += 1) {
    const activatedNow = book.entries.filter((entry) => entry.enabled && active.has(entry.id))
    const extra = book.entries.filter(
      (entry) =>
        entry.enabled &&
        !active.has(entry.id) &&
        !entry.constant &&
        entry.keys.some((key) => hit(scanText, key)) &&
        (!entry.selective || entry.secondaryKeys.some((key) => hit(scanText, key))),
    )
    if (extra.length === 0) break
    for (const entry of extra) activate(entry)
    scanText = `${scanText} ${activatedNow.map((entry) => entry.content).join(' ')}`
  }
  const ordered = book.entries
    .filter((entry) => active.has(entry.id) && (includeConstant || !entry.constant))
    .sort((a, b) => a.order - b.order)
  const activated = []
  let used = 0
  for (const entry of ordered) {
    if (activated.length > 0 && used + entry.content.length > budgetChars) continue
    activated.push(entry)
    used += entry.content.length
  }
  return { activated, truncated: ordered.length - activated.length, scanned: book.entries.length }
}

/** 追加条目；同名条目拒绝，避免同一设定两处不一致。 */
export function addLoreEntry(document, input) {
  const book = normalizeLorebook(document)
  const entry = normalizeLoreEntry({ ...input, id: undefined })
  if (!entry) throw new Error('世界书条目缺少正文')
  if (!entry.constant && entry.keys.length === 0) throw new Error('非常驻条目必须至少有一个关键词')
  const dup = book.entries.find((item) => item.name === entry.name)
  if (dup) throw new Error(`世界书已存在同名条目 ${entry.name}（id=${dup.id}）`)
  book.entries.push(entry)
  book.entries.sort((a, b) => a.order - b.order)
  return { book, entry }
}
