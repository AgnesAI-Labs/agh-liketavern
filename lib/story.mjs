/* 剧情（story）状态：元数据、世界状态增量、分支快照。
 *
 * 上游约束是「角色资产共享、剧情状态隔离」：同一张卡可以同时跑多条剧情，
 * 分支从来源剧情复制一份快照，之后互不影响。这里保留同样语义——
 * 每条剧情一个独立目录，世界状态按点路径写入，并把每次改动记进 deltas 便于回看，
 * 分支用目录复制实现，目标已存在时明确报错而不是覆盖。
 */

import fs from 'node:fs'
import path from 'node:path'
import { copyDir, dirStats, exists, listDirs, readJson, storiesDir, storyDir, writeJson } from './store.mjs'

export function storyPaths(cardId, storyId, root) {
  const dir = storyDir(cardId, storyId, root)
  return {
    dir,
    meta: path.join(dir, 'meta.json'),
    memory: path.join(dir, 'memory.json'),
    worldstate: path.join(dir, 'worldstate.json'),
  }
}

export function readStoryMeta(cardId, storyId, root) {
  return readJson(storyPaths(cardId, storyId, root).meta, null)
}

export function listStories(cardId, root) {
  const base = storiesDir(cardId, root)
  const stories = []
  for (const id of listDirs(base)) {
    const meta = readJson(path.join(base, id, 'meta.json'), null)
    const memory = readJson(path.join(base, id, 'memory.json'), null)
    stories.push({
      id,
      title: typeof meta?.title === 'string' && meta.title ? meta.title : id,
      createdAt: meta?.createdAt || '',
      forkedFrom: meta?.forkedFrom || '',
      memories: Array.isArray(memory?.entries) ? memory.entries.length : 0,
    })
  }
  return stories
}

/** 创建剧情目录；已存在时返回现有元数据而不是覆盖。 */
export function ensureStory(cardId, storyId, root, { title = '' } = {}) {
  const paths = storyPaths(cardId, storyId, root)
  const existing = readJson(paths.meta, null)
  if (existing) return { meta: existing, created: false }
  const meta = {
    version: 1,
    id: storyId,
    cardId,
    title: title || storyId,
    createdAt: new Date().toISOString(),
    forkedFrom: '',
  }
  writeJson(paths.meta, meta)
  if (!exists(paths.memory)) writeJson(paths.memory, { version: 1, entries: [] })
  if (!exists(paths.worldstate)) writeJson(paths.worldstate, { version: 1, state: {}, deltas: [] })
  return { meta, created: true }
}

export function readWorldState(cardId, storyId, root) {
  const document = readJson(storyPaths(cardId, storyId, root).worldstate, null)
  if (!document || typeof document !== 'object') return { version: 1, state: {}, deltas: [] }
  return {
    version: 1,
    state: document.state && typeof document.state === 'object' && !Array.isArray(document.state) ? document.state : {},
    deltas: Array.isArray(document.deltas) ? document.deltas : [],
  }
}

function splitPath(dotPath) {
  const parts = String(dotPath ?? '')
    .split('.')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) throw new Error('世界状态路径不能为空，例如 reputation.guard')
  if (parts.length > 8) throw new Error('世界状态路径层级不能超过 8 层')
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') {
      throw new Error(`世界状态路径含保留字段 ${part}`)
    }
    if (part.length > 64) throw new Error('世界状态路径单段不能超过 64 字符')
  }
  return parts
}

function readAt(state, parts) {
  let cursor = state
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return undefined
    cursor = cursor[part]
  }
  return cursor
}

/** 写入点路径，返回前后值；上一值同时记进 deltas，便于撤销与审计。 */
export function setWorldValue(document, dotPath, value, note = '') {
  const parts = splitPath(dotPath)
  const state = { ...(document.state || {}) }
  const previous = readAt(state, parts)
  const next = value === null ? null : value
  let cursor = state
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    const child = cursor[key]
    if (!child || typeof child !== 'object' || Array.isArray(child)) cursor[key] = {}
    cursor = cursor[key]
  }
  const last = parts[parts.length - 1]
  if (next === null) delete cursor[last]
  else cursor[last] = next
  const delta = {
    id: `delta-${(document.deltas || []).length + 1}`,
    path: parts.join('.'),
    previous: previous === undefined ? null : previous,
    next,
    note: String(note || ''),
    at: new Date().toISOString(),
  }
  const deltas = Array.isArray(document.deltas) ? [...document.deltas, delta] : [delta]
  return { document: { version: 1, state, deltas }, delta }
}

/** 分支：复制来源剧情目录到新 storyId，记录 forkedFrom；目标已存在时抛错。 */
export function forkStory(cardId, fromStoryId, newStoryId, root) {
  const from = storyPaths(cardId, fromStoryId, root)
  const to = storyPaths(cardId, newStoryId, root)
  if (!exists(from.meta)) throw new Error(`来源剧情 ${fromStoryId} 不存在`)
  if (exists(to.dir)) throw new Error(`目标剧情 ${newStoryId} 已存在`)
  copyDir(from.dir, to.dir)
  const meta = readJson(to.meta, null) || {}
  const forked = {
    ...meta,
    id: newStoryId,
    cardId,
    title: typeof meta.title === 'string' && meta.title ? `${meta.title}（分支）` : newStoryId,
    forkedFrom: fromStoryId,
    createdAt: new Date().toISOString(),
  }
  writeJson(to.meta, forked)
  return { meta: forked, stats: dirStats(to.dir) }
}

export function storyStats(cardId, storyId, root) {
  const paths = storyPaths(cardId, storyId, root)
  if (!exists(paths.dir)) return null
  return { ...dirStats(paths.dir), hasMemory: exists(paths.memory), hasWorldState: exists(paths.worldstate) }
}

export function removeStory(cardId, storyId, root) {
  const paths = storyPaths(cardId, storyId, root)
  if (!exists(paths.dir)) throw new Error(`剧情 ${storyId} 不存在`)
  fs.rmSync(paths.dir, { recursive: true, force: true })
  return true
}
