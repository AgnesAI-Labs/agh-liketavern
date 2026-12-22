/* 长期记忆：BM25 检索、写入与更新。
 *
 * 上游把记忆按剧情隔离存放，用 BM25 找回相关条目，并允许模型按需写入或修订事实。
 * 这里保留同样的数据语义（条目、关键词、来源引用、置顶），实现为纯函数：
 * 分词对拉丁词按词边界、对汉字按单字与二元组，避免依赖任何分词库。
 * 检索只返回排序后的命中，绝不改动文件；写入与更新由调用方落盘。
 */

import { randomId } from './store.mjs'

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'was', 'were', 'are', 'you', 'your',
  'his', 'her', 'its', 'they', 'them', 'then', 'than', 'but', 'not', 'all', 'any', 'can', 'will', 'would',
  'into', 'out', 'about', 'just', 'very', 'too', 'also', 'what', 'when', 'where', 'who', 'how', 'why',
  '一个', '这个', '那个', '什么', '怎么', '因为', '所以', '但是', '而且', '就是', '已经', '还', '也',
])

const K1 = 1.2
const B = 0.75

/** 分词：拉丁词折叠小写，汉字切单字 + 相邻二元组。 */
export function tokenize(text) {
  const raw = String(text ?? '').normalize('NFKC').toLowerCase()
  const tokens = []
  const latin = raw.match(/[a-z0-9_]{2,}/g) || []
  for (const word of latin) {
    if (!STOPWORDS.has(word)) tokens.push(word)
  }
  const cjkRuns = raw.match(/[\u3400-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i += 1) {
      const char = run[i]
      if (!STOPWORDS.has(char)) tokens.push(char)
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2))
    }
  }
  return tokens
}

export function emptyMemory() {
  return { version: 1, entries: [] }
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const text = typeof entry.text === 'string' ? entry.text.trim() : ''
  if (!text) return null
  return {
    id: typeof entry.id === 'string' && entry.id ? entry.id : randomId('mem'),
    text,
    tags: Array.isArray(entry.tags) ? entry.tags.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim()) : [],
    keywords: Array.isArray(entry.keywords) ? entry.keywords.filter((k) => typeof k === 'string' && k) : [],
    sourceRef: typeof entry.sourceRef === 'string' ? entry.sourceRef : '',
    pinned: entry.pinned === true,
    createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date(0).toISOString(),
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : undefined,
  }
}

export function normalizeMemory(document) {
  const base = emptyMemory()
  if (!document || typeof document !== 'object') return base
  const entries = Array.isArray(document.entries) ? document.entries.map(normalizeEntry).filter(Boolean) : []
  return { version: 1, entries }
}

/** BM25 打分；查询为空时按置顶 + 更新时间排序。 */
export function searchMemory(document, query, { limit = 5, tokenBudget = 800 } = {}) {
  const memory = normalizeMemory(document)
  const max = Math.max(1, Math.min(Number(limit) || 5, 50))
  const queryTokens = [...new Set(tokenize(query))]
  if (queryTokens.length === 0) {
    const recent = [...memory.entries]
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, max)
    return { hits: recent.map((entry) => ({ ...entry, score: 0 })), total: memory.entries.length, mode: 'recent' }
  }
  const docs = memory.entries.map((entry) => {
    const tokens = tokenize(`${entry.text} ${(entry.tags || []).join(' ')} ${entry.keywords.join(' ')}`)
    const freq = new Map()
    for (const token of tokens) freq.set(token, (freq.get(token) || 0) + 1)
    return { entry, freq, length: tokens.length || 1 }
  })
  if (docs.length === 0) return { hits: [], total: 0, mode: 'bm25' }
  const avgdl = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length
  const df = new Map()
  for (const doc of docs) {
    for (const token of new Set(doc.freq.keys())) df.set(token, (df.get(token) || 0) + 1)
  }
  const scored = []
  for (const doc of docs) {
    let score = 0
    for (const token of queryTokens) {
      const tf = doc.freq.get(token) || 0
      if (tf === 0) continue
      const n = df.get(token) || 0
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (doc.length / avgdl))))
    }
    if (doc.entry.pinned) score += 0.05
    if (score > 0) scored.push({ ...doc.entry, score: Number(score.toFixed(4)) })
  }
  scored.sort((a, b) => b.score - a.score || String(b.createdAt).localeCompare(String(a.createdAt)))
  const hits = []
  let used = 0
  for (const hit of scored.slice(0, max)) {
    if (hits.length > 0 && used + hit.text.length > tokenBudget) break
    hits.push(hit)
    used += hit.text.length
  }
  return { hits, total: memory.entries.length, mode: 'bm25' }
}

function toStrList(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()))]
    : []
}

/** 追加一条记忆；完全重复的正文拒绝写入，避免同轮重复落盘。 */
export function addMemory(document, { body: inputBody, text, tags = [], keys = [], keywords = [], sourceRef = '', pinned = false }) {
  const memory = normalizeMemory(document)
  const body = String(inputBody ?? text ?? '').trim()
  if (!body) throw new Error('记忆正文不能为空')
  const fingerprint = body.replace(/\s+/g, ' ').toLowerCase()
  const duplicate = memory.entries.find((entry) => entry.text.replace(/\s+/g, ' ').toLowerCase() === fingerprint)
  if (duplicate) return { memory, entry: duplicate, duplicate: true }
  const entry = {
    id: randomId('mem'),
    text: body,
    tags: toStrList(tags),
    keywords: toStrList([...keywords, ...keys]),
    sourceRef: String(sourceRef || ''),
    pinned: pinned === true,
    createdAt: new Date().toISOString(),
  }
  memory.entries.push(entry)
  return { memory, entry, duplicate: false }
}

/** 修订一条记忆；正文替换，标签与关键词取并集；ID 与创建时间保持不变。 */
export function updateMemory(document, { id, body: inputBody, text, tags, keys, keywords, pinned }) {
  const memory = normalizeMemory(document)
  const target = memory.entries.find((entry) => entry.id === id)
  if (!target) throw new Error(`未找到记忆条目 ${id}`)
  const bodyInput = inputBody ?? text
  if (typeof bodyInput === 'string') {
    const body = bodyInput.trim()
    if (!body) throw new Error('记忆正文不能为空')
    target.text = body
  }
  const addTags = toStrList(tags)
  if (addTags.length > 0) target.tags = [...new Set([...(target.tags || []), ...addTags])]
  const addKeys = toStrList([...(Array.isArray(keywords) ? keywords : []), ...(Array.isArray(keys) ? keys : [])])
  if (addKeys.length > 0) target.keywords = [...new Set([...(target.keywords || []), ...addKeys])]
  if (typeof pinned === 'boolean') target.pinned = pinned
  target.updatedAt = new Date().toISOString()
  return { memory, entry: target }
}
