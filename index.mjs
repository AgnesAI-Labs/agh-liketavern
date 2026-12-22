/* AGH 社区插件：Tavern（角色卡 / 世界书 / 记忆 / 世界状态 / 剧情分支）。
 *
 * 源包是上游宿主的 Web 插件：宿主半侧注册设置、remote 方法与会话生命周期，浏览器半侧
 * 绘制五个 slot。本次转换不注册 slots/hooks/services，只保留真正可移植的契约——
 * 「角色资产共享、剧情状态隔离」的数据层与 15 个 tavern_ 工具的语义：
 *
 *   只读：card_list / card_read / lore_read / memory_search / story_list
 *         asset_list / asset_read / prompt_build
 *   写入：card_import / lorebook_write / memory_write / memory_update
 *         worldstate_update / story_fork / story_remove
 *
 * 数据根为工作目录下的 .agh-tavern（可用 AGH_TAVERN_HOME 覆盖），不读写宿主私有目录；
 * 目录语义与上游一致：characters/<cardId>/card.json、stories/<storyId>/*、lorebooks/<id>.json。
 * 角色卡解析、世界书命中、BM25 检索与提示词组装都在 lib/ 的纯函数里，
 * 工具壳只做参数校验、读写与可读文本渲染；任何失败都折成可读错误文本，不抛出。
 */

import fs, { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CardParseError, parseCharacterCard, summarizeCard } from './lib/card.mjs'
import { addLoreEntry, normalizeLorebook, normalizeLoreEntry } from './lib/lore.mjs'
import { addMemory, normalizeMemory, searchMemory, updateMemory } from './lib/memory.mjs'
import { buildContext, worldStateLines } from './lib/prompt.mjs'
import {
  cardDir,
  cardFile,
  charactersDir,
  dataRoot,
  exists,
  listDirs,
  listJsonFiles,
  lorebookFile,
  lorebooksDir,
  makeCardId,
  readJson,
  slug,
  writeJson,
} from './lib/store.mjs'
import {
  ensureStory,
  forkStory,
  listStories,
  readStoryMeta,
  readWorldState,
  storyPaths,
  storyStats,
} from './lib/story.mjs'

export const name = 'agh-liketavern'
export const inject = ['tools', 'skills']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = path.join(HERE, 'SKILL.md')

const Kind = Symbol.for('TypeBox.Kind')

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const strList = (options = {}) => ({ [Kind]: 'Array', type: 'array', items: str(), ...options })

const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const EMPTY = obj({})

function textResult(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failResult(message) {
  return { content: [{ type: 'text', text: String(message ?? '未知错误') }], isError: true }
}

function guard(fn) {
  return async (args = {}) => {
    try {
      return await fn(args && typeof args === 'object' ? args : {})
    } catch (error) {
      if (error instanceof CardParseError) return failResult(`角色卡解析失败：${error.message}`)
      return failResult(error?.message || String(error))
    }
  }
}

function requireString(args, key) {
  const value = typeof args[key] === 'string' ? args[key].trim() : ''
  if (!value) throw new Error(`缺少必填参数 ${key}`)
  return value
}

function optionalString(args, key) {
  return typeof args[key] === 'string' ? args[key].trim() : ''
}

function loadCardDocument(cardId, root) {
  const file = cardFile(cardId, root)
  const document = readJson(file, null)
  if (!document) throw new Error(`未找到角色卡 ${cardId}（${file}）`)
  return document
}

function resolveCardId(args, root) {
  const explicit = optionalString(args, 'cardId')
  if (explicit) return explicit
  const cards = listDirs(charactersDir(root))
  if (cards.length === 0) throw new Error('还没有导入任何角色卡，先用 tavern_card_import 导入一张')
  if (cards.length > 1) throw new Error(`存在 ${cards.length} 张角色卡，请显式传 cardId：${cards.join('、')}`)
  return cards[0]
}

/** 剧情解析：显式 storyId → 唯一剧情 → 主剧情 main（可创建）。 */
function resolveStoryId(args, root, { create = false } = {}) {
  const explicit = optionalString(args, 'storyId')
  if (explicit) return explicit
  const cardId = resolveCardId(args, root)
  const stories = listStories(cardId, root)
  if (stories.length === 0) return 'main'
  if (stories.length === 1) return stories[0].id
  const main = stories.find((story) => story.id === 'main')
  if (main) return main.id
  if (create) return 'main'
  throw new Error(`存在 ${stories.length} 条剧情，请显式传 storyId：${stories.map((story) => story.id).join('、')}`)
}

function listLorebooks(root) {
  return listJsonFiles(lorebooksDir(root))
}

/** 汇总可被 tavern_lore_read 读到的条目：共享世界书算 global，角色内嵌世界书算 character。 */
function collectLoreEntries(args, root) {
  const out = []
  const seen = new Set()
  const lorebookId = optionalString(args, 'lorebookId')
  let card = null
  if (!lorebookId) {
    try {
      card = loadCardDocument(resolveCardId(args, root), root)
    } catch {
      card = null
    }
  }
  const books = lorebookId ? [lorebookId] : listLorebooks(root)
  for (const id of books) {
    const document = readJson(lorebookFile(id, root), null)
    if (!document) {
      if (lorebookId) throw new Error(`未找到世界书 ${id}`)
      continue
    }
    const book = normalizeLorebook(document, id)
    for (const entry of book.entries) {
      const key = `${book.id}:${entry.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ ...entry, source: 'global', book: book.name, bookId: book.id })
    }
  }
  for (const raw of Array.isArray(card?.loreEntries) ? card.loreEntries : []) {
    const entry = normalizeLoreEntry(raw)
    if (!entry) continue
    const key = `${card.lorebookName || card.name}:${entry.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...entry, source: 'character', book: card.lorebookName || `${card.name} 的内嵌世界书`, bookId: '' })
  }
  return out
}

/** 可读资产白名单：数据根下的 JSON 文本，排除 WAL、临时文件与二进制。 */
function readableAssetPath(relative, root) {
  const cleaned = String(relative ?? '').trim()
  if (!cleaned) throw new Error('path 不能为空')
  const target = path.resolve(root, cleaned)
  const base = path.resolve(root)
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error(`path 越出 Tavern 数据根：${cleaned}（只能读 ${base} 内的文本资产）`)
  }
  if (!/\.(json|md|txt|ya?ml)$/i.test(target)) throw new Error(`path 只支持 json / md / txt / yaml 文本资产：${cleaned}`)
  return target
}

/** 列表目录：数据根下所有可读文本资产的相对路径。 */
function listReadableAssets(root) {
  const out = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'wal' || entry.name === '.git') continue
        walk(full)
      } else if (entry.isFile() && /\.(json|md|txt|ya?ml)$/i.test(entry.name) && !entry.name.endsWith('.tmp')) {
        out.push({ path: path.relative(root, full), bytes: fs.statSync(full).size })
      }
    }
  }
  walk(root)
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

function resolveLorebook(args, card, root) {
  const lorebookId = optionalString(args, 'lorebookId')
  if (lorebookId) {
    const shared = readJson(lorebookFile(lorebookId, root), null)
    if (!shared) throw new Error(`未找到世界书 ${lorebookId}`)
    return normalizeLorebook(shared, lorebookId)
  }
  const cardLorebookId = typeof card?.lorebookId === 'string' ? card.lorebookId : ''
  if (cardLorebookId) {
    const fromDisk = readJson(lorebookFile(cardLorebookId, root), null)
    if (fromDisk) return normalizeLorebook(fromDisk)
  }
  if (Array.isArray(card?.loreEntries) && card.loreEntries.length > 0) {
    return normalizeLorebook({ name: card.lorebookName || `${card.name} 的内嵌世界书`, entries: card.loreEntries })
  }
  return normalizeLorebook(null, card?.lorebookName || '世界书')
}

function formatCardView(card, cardId, root) {
  const stories = listStories(cardId, root)
  const greetings = [card.firstMessage, ...(Array.isArray(card.alternateGreetings) ? card.alternateGreetings : [])]
    .filter((item) => typeof item === 'string' && item.trim())
  const lines = [
    `# ${card.name}`,
    `cardId: ${cardId}`,
    `规格: ${card.spec}${card.png ? '（PNG 内嵌）' : ''}`,
    card.creator ? `作者: ${card.creator}${card.characterVersion ? ` / 版本 ${card.characterVersion}` : ''}` : '',
    card.description ? `\n## 描述\n${card.description}` : '',
    card.personality ? `\n## 性格\n${card.personality}` : '',
    card.scenario ? `\n## 场景\n${card.scenario}` : '',
    greetings.length > 0 ? `\n## 开场白（${greetings.length} 条）\n${greetings.map((item, index) => `${index + 1}. ${item}`).join('\n')}` : '',
    card.exampleMessages ? `\n## 对话示例\n${card.exampleMessages}` : '',
    card.systemPrompt ? `\n## 系统提示\n${card.systemPrompt}` : '',
    card.postHistoryInstructions ? `\n## 作者注释\n${card.postHistoryInstructions}` : '',
    Array.isArray(card.tags) && card.tags.length > 0 ? `\n标签: ${card.tags.join('、')}` : '',
    `\n世界书条目: ${Array.isArray(card.loreEntries) ? card.loreEntries.length : 0}`,
    `剧情（${stories.length} 条）: ${stories.map((story) => `${story.id}（记忆 ${story.memories}）`).join('、') || '暂无'}`,
  ]
  return lines.filter(Boolean).join('\n')
}

/* -------------------------------------------------------------------------- */
/* 工具定义                                                                    */
/* -------------------------------------------------------------------------- */

const readMeta = { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
const writeMeta = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
const mutateMeta = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }

function buildTools() {
  return [
    {
      name: 'tavern_card_list',
      description: '列出已导入的 Tavern 角色卡（名称、规格、开场白数、世界书条目数）与剧情数量。',
      parameters: EMPTY,
      meta: { ...readMeta },
      execute: guard(async () => {
        const root = dataRoot()
        const cards = listDirs(charactersDir(root))
        if (cards.length === 0) return textResult(`数据目录 ${root} 中还没有角色卡。用 tavern_card_import 导入 PNG 或 JSON 角色卡。`)
        const rows = cards.map((cardId) => {
          const card = readJson(cardFile(cardId, root), null)
          const summary = card ? summarizeCard(card) : null
          const stories = listStories(cardId, root)
          return {
            cardId,
            name: summary?.name || cardId,
            spec: summary?.spec || '未知',
            greetings: summary?.greetings ?? 0,
            loreEntries: summary?.loreEntries ?? 0,
            stories: stories.length,
          }
        })
        return textResult([`数据目录: ${root}`, ...rows.map((row) => `- ${row.cardId}｜${row.name}｜${row.spec}｜开场白 ${row.greetings}｜世界书 ${row.loreEntries}｜剧情 ${row.stories}`)].join('\n'))
      }),
    },
    {
      name: 'tavern_card_read',
      description: '读取一张角色卡的完整设定（描述、性格、场景、开场白、系统提示、作者注释、世界书条目数与剧情列表）。',
      parameters: obj({ cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }) }, []),
      meta: { ...readMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const card = loadCardDocument(cardId, root)
        return textResult(formatCardView(card, cardId, root))
      }),
    },
    {
      name: 'tavern_lore_read',
      description:
        '阅读世界书（共享世界书 / 角色内嵌世界书）。已知 uid 或关键词直接传 uid/query 取正文；仅未知目标时不带参数看目录（uid/键/摘要）。不要整本倾倒。仅当本轮 context 缺关键设定时调用。',
      parameters: obj(
        {
          uid: str({ description: '条目 uid（或条目 id）；优先精确匹配' }),
          query: str({ description: '关键词，匹配键/名称/正文' }),
          source: str({ description: '限定来源：global / character / persona / chat / delta', enum: ['global', 'character', 'persona', 'chat', 'delta'] }),
          topK: num({ description: 'query 模式返回条数（默认 6，最大 20）', minimum: 1, maximum: 20 }),
          cardId: str({ description: '角色目录 ID；省略时用唯一角色卡的内嵌世界书' }),
          lorebookId: str({ description: '只读指定的共享世界书 ID；省略时读全部共享世界书 + 角色内嵌世界书' }),
        },
        [],
      ),
      meta: { ...readMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const source = optionalString(args, 'source')
        const uid = optionalString(args, 'uid')
        const query = optionalString(args, 'query')
        const topK = Math.max(1, Math.min(Number(args.topK) || 6, 20))
        if (source && !['global', 'character', 'persona', 'chat', 'delta'].includes(source)) {
          throw new Error(`invalid-args：source 只支持 global / character / persona / chat / delta（收到 ${source}）`)
        }
        if (source === 'persona' || source === 'chat' || source === 'delta') {
          return textResult(`source=${source} 在本次转换里没有对应存储层：人设/会话世界书与变化层改由 tavern_worldstate_update 记录。可读来源限 global / character。`)
        }
        const all = collectLoreEntries(args, root).filter((entry) => !source || entry.source === source)
        if (all.length === 0) {
          return textResult('没有可读的世界书条目：先用 tavern_card_import 导入带内嵌世界书的角色卡，或用 tavern_lorebook_write 向共享世界书写入条目。')
        }
        const header = (entries) => `共 ${entries.length} 条可读条目${source ? `（source=${source}）` : ''}`
        if (!uid && !query) {
          const rows = all.map((entry) => `- ${entry.id}｜${entry.source}｜${entry.book}｜${entry.name}｜关键词: ${entry.keys.join('、') || '（常驻）'}｜${entry.content.slice(0, 40)}`)
          return textResult(`${header(all)}，目录（按 uid 取正文）：\n${rows.join('\n')}`)
        }
        if (uid) {
          const exact = all.find((entry) => entry.id === uid || entry.keys.includes(uid) || entry.name === uid)
          if (!exact) {
            return textResult(`not-found：没有 uid/键/名称 = ${uid} 的世界书条目。不带参数调用可看目录。`)
          }
          return textResult(`[${exact.name}] source=${exact.source}｜世界书 ${exact.book}｜uid=${exact.id}｜关键词: ${exact.keys.join('、') || '（常驻）'}\n${exact.content}`)
        }
        const needle = query.normalize('NFKC').toLowerCase()
        const scored = all
          .map((entry) => {
            const keyHit = entry.keys.some((key) => key.normalize('NFKC').toLowerCase().includes(needle) || needle.includes(key.normalize('NFKC').toLowerCase()))
            const nameHit = entry.name.normalize('NFKC').toLowerCase().includes(needle)
            const bodyHit = entry.content.normalize('NFKC').toLowerCase().includes(needle)
            const score = (keyHit ? 3 : 0) + (nameHit ? 2 : 0) + (bodyHit ? 1 : 0) + (entry.constant ? 1 : 0)
            return { entry, score }
          })
          .filter((row) => row.score > 0)
          .sort((a, b) => b.score - a.score)
        if (scored.length === 0) return textResult(`${header(all)}；查询「${query}」未命中任何条目。`)
        const rows = scored.slice(0, topK).map((row) => `[${row.entry.name}] uid=${row.entry.id}｜${row.entry.source}｜世界书 ${row.entry.book}\n${row.entry.content}`)
        const trimmed = scored.length > topK ? `\n（另有 ${scored.length - topK} 条命中未显示，可提高 topK）` : ''
        return textResult(`命中 ${scored.length} 条，显示前 ${Math.min(topK, scored.length)} 条：\n\n${rows.join('\n\n')}${trimmed}`)
      }),
    },
    {
      name: 'tavern_memory_search',
      description: '检索当前角色的长期记忆（BM25）。仅当 runtime context 里的记忆不够、需要核对更早事实时调用；不要每轮例行检索。',
      parameters: obj(
        {
          query: str({ description: '检索查询（自然语言或关键词）' }),
          topK: num({ description: '返回条数上限（默认 5，最大 20）', minimum: 1, maximum: 20 }),
          cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }),
          storyId: str({ description: '剧情 ID；省略时用唯一剧情或主剧情 main' }),
        },
        ['query'],
      ),
      meta: { ...readMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const query = requireString(args, 'query')
        const cardId = resolveCardId(args, root)
        const storyId = resolveStoryId(args, root)
        const memory = readJson(storyPaths(cardId, storyId, root).memory, null)
        if (!memory) return textResult(`剧情 ${cardId}/${storyId} 还没有记忆文件；先用 tavern_memory_write 写入一条。`)
        const result = searchMemory(memory, query, { limit: Math.max(1, Math.min(Number(args.topK) || 5, 20)) })
        if (result.hits.length === 0) return textResult(`剧情 ${storyId} 共 ${result.total} 条记忆，查询「${query}」没有命中。`)
        const rows = result.hits.map((hit) => `- ${hit.id}｜得分 ${hit.score}${hit.pinned ? '｜置顶' : ''}${hit.tags?.length ? `｜标签 ${hit.tags.join('、')}` : ''}${hit.keywords?.length ? `｜关键词 ${hit.keywords.join('、')}` : ''}\n  ${hit.text}`)
        return textResult(`剧情 ${storyId}（${result.mode}）命中 ${result.hits.length}/${result.total} 条：\n${rows.join('\n')}`)
      }),
    },
    {
      name: 'tavern_story_list',
      description: '列出一条角色下的全部剧情（标题、创建时间、来源分支、记忆条数与文件占用）。',
      parameters: obj({ cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }) }, []),
      meta: { ...readMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const stories = listStories(cardId, root)
        if (stories.length === 0) return textResult(`角色 ${cardId} 下还没有剧情。第一次写入记忆或世界状态时会自动创建。`)
        const rows = stories.map((story) => {
          const stats = storyStats(cardId, story.id, root)
          return `- ${story.id}｜${story.title}｜记忆 ${story.memories}｜创建 ${story.createdAt || '未知'}${story.forkedFrom ? `｜分支自 ${story.forkedFrom}` : ''}${stats ? `｜${stats.files} 文件 ${stats.bytes} 字节` : ''}`
        })
        return textResult(`角色 ${cardId} 的剧情（${stories.length}）：\n${rows.join('\n')}`)
      }),
    },
    {
      name: 'tavern_asset_list',
      description: '列出当前 Tavern 数据根可读文本资产（角色卡、共享世界书、剧情文件），与 tavern_asset_read 的白名单一致（不含 WAL/图片）。读取正文用 tavern_asset_read。不要每轮例行调用。',
      parameters: EMPTY,
      meta: { ...readMeta },
      execute: guard(async () => {
        const root = dataRoot()
        if (!exists(root)) return textResult(`数据目录 ${root} 尚未创建：还没有导入角色卡或世界书。`)
        const cards = listDirs(charactersDir(root))
        const books = listLorebooks(root)
        const assets = listReadableAssets(root)
        const lines = [
          `数据目录: ${root}`,
          `角色卡（${cards.length}）: ${cards.join('、') || '无'}`,
          `共享世界书（${books.length}）: ${books.join('、') || '无'}`,
        ]
        for (const cardId of cards) {
          const stories = listStories(cardId, root)
          lines.push(`- ${cardId} 的剧情: ${stories.map((story) => story.id).join('、') || '无'}`)
        }
        const shown = assets.slice(0, 60).map((asset) => `${asset.path}（${asset.bytes} 字节）`)
        lines.push(`可读文本资产（${assets.length}）:`, ...shown.map((line) => `  ${line}`))
        if (assets.length > shown.length) lines.push(`  ……还有 ${assets.length - shown.length} 个，用 tavern_asset_read 按 path 定位`)
        return textResult(lines.join('\n'))
      }),
    },
    {
      name: 'tavern_asset_read',
      description:
        '阅读 Tavern 数据根内的文本文件（角色卡、世界书、记忆、世界状态等 JSON/MD/TXT/YAML；不读 WAL 与图片）。path 为相对数据根的路径，如 characters/<cardId>/card.json；preset 传 list 或 catalog/* 列资产目录；按目录返回的完整 identifier 读取正文用 presetIdentifier。preset 与 presetIdentifier 互斥。',
      parameters: obj(
        {
          path: str({ description: '数据根内的相对路径' }),
          preset: str({ description: 'list / catalog/* 列出可读资产目录；与 presetIdentifier 互斥' }),
          presetIdentifier: str({ description: '目录返回的完整 identifier（即相对路径），精确读取该文件正文；保留前后空白。与 preset 互斥' }),
        },
        [],
      ),
      meta: { ...readMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const hasPreset = Object.hasOwn(args, 'preset')
        const hasExact = Object.hasOwn(args, 'presetIdentifier')
        if (hasPreset && hasExact) throw new Error('invalid-args：preset 与 presetIdentifier 不能同时提供，请选择目录命令或精确条目')
        const pathArg = optionalString(args, 'path')
        const presetArg = optionalString(args, 'preset')
        const exactArg = hasExact ? String(args.presetIdentifier ?? '') : ''
        if (!pathArg && !hasPreset && !hasExact) throw new Error('需要 path、preset 或 presetIdentifier。先用 tavern_asset_list 看目录。')
        if (hasExact && !exactArg.trim()) throw new Error('invalid-args：presetIdentifier 不能为空')
        const parts = []
        if (hasExact || (presetArg && !/^(list|catalog\/.*)$/i.test(presetArg))) {
          const identifier = hasExact ? exactArg : presetArg
          const file = readableAssetPath(identifier, root)
          if (!exists(file)) throw new Error(`not-found：资产 ${identifier} 不存在。preset=list 可看目录。`)
          const text = readFileSync(file, 'utf8')
          parts.push(`asset: ${path.relative(root, file)}\n${text}`)
        } else if (presetArg) {
          const assets = listReadableAssets(root)
          parts.push(`资产目录（${assets.length}）：\n${assets.map((asset) => `- ${asset.path}（${asset.bytes} 字节）`).join('\n') || '-（空）'}`)
        }
        if (pathArg) {
          const file = readableAssetPath(pathArg, root)
          if (!exists(file)) throw new Error(`not-found：资产 ${pathArg} 不存在。preset=list 可看目录。`)
          parts.push(`asset: ${path.relative(root, file)}\n${readFileSync(file, 'utf8')}`)
        }
        const text = parts.join('\n\n')
        const limit = 24000
        return textResult(text.length > limit ? `${text.slice(0, limit)}\n…（已截断，完整内容用更具体的 path 读取）` : text)
      }),
    },
    {
      name: 'tavern_prompt_build',
      description: '组装本轮上下文块：角色设定 + 命中世界书 + 检索记忆 + 世界状态 + 导演指令，按预算截断并给出分节统计。',
      parameters: obj(
        {
          cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }),
          storyId: str({ description: '剧情 ID；省略时只用角色卡与世界书' }),
          turnText: str({ description: '本轮用户输入与最近上下文，用于世界书命中与记忆检索' }),
          budget: num({ description: '总字符预算，默认 6000', minimum: 800, maximum: 40000 }),
        },
        ['turnText'],
      ),
      meta: { ...readMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const card = loadCardDocument(cardId, root)
        const book = resolveLorebook(args, card, root)
        const storyId = optionalString(args, 'storyId')
        let memory = null
        let worldstate = null
        if (storyId) {
          memory = readJson(storyPaths(cardId, storyId, root).memory, null)
          worldstate = readJson(storyPaths(cardId, storyId, root).worldstate, null)
        }
        const plan = buildContext({
          card,
          lorebook: book,
          memory,
          worldstate,
          turnText: optionalString(args, 'turnText'),
          budget: Number(args.budget) || 6000,
        })
        const stats = plan.sections.map((section) => `${section.title} ${section.chars} 字`).join('｜')
        return textResult(`${plan.text}\n\n---\n共 ${plan.used}/${plan.budget} 字｜${stats}｜世界书扫描 ${plan.loreScanned} 条｜记忆库 ${plan.memoryTotal} 条`)
      }),
    },
    {
      name: 'tavern_card_import',
      description: '导入 SillyTavern V1/V2/V3 角色卡（PNG 内嵌文本块或 JSON）。内嵌世界书按默认一并保存，可显式跳过。',
      parameters: obj(
        {
          path: str({ description: '本机角色卡文件路径（.png 或 .json）' }),
          format: str({ description: '解析格式：auto / png / json', enum: ['auto', 'png', 'json'] }),
          importLorebook: bool({ description: '是否把内嵌世界书另存为共享世界书，默认 true' }),
        },
        ['path'],
      ),
      meta: { ...writeMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const filePath = requireString(args, 'path')
        const resolvedPath = path.resolve(filePath)
        const workspaceBase = path.resolve(process.cwd())
        const dataBase = path.resolve(root)
        const inWorkspace =
          resolvedPath === workspaceBase || resolvedPath.startsWith(`${workspaceBase}${path.sep}`)
        const inDataRoot = resolvedPath === dataBase || resolvedPath.startsWith(`${dataBase}${path.sep}`)
        if (!inWorkspace && !inDataRoot) {
          throw new Error(`只允许读取工作目录或 Tavern 数据根内的角色卡文件：${resolvedPath}（工作目录 ${workspaceBase}）`)
        }
        if (!/\.(png|json)$/i.test(resolvedPath)) throw new Error('角色卡只支持 .png 或 .json 文件')
        const buffer = readFileSync(resolvedPath)
        const format = optionalString(args, 'format') || 'auto'
        const card = parseCharacterCard(buffer, { format })
        const cardId = makeCardId(card.name, `${card.name}|${card.description.slice(0, 64)}|${card.firstMessage.slice(0, 64)}`)
        const withLorebook = args.importLorebook !== false
        let lorebookId = ''
        if (withLorebook && card.loreEntries.length > 0) {
          lorebookId = `${slug(card.name)}-${cardId.split('-').pop()}`
          writeJson(lorebookFile(lorebookId, root), {
            version: 1,
            id: lorebookId,
            name: card.lorebookName || `${card.name} 的世界书`,
            entries: card.loreEntries.map((entry, index) => ({ ...entry, id: `lore-entry-${index + 1}` })),
          })
        }
        const stored = {
          ...card,
          cardId,
          lorebookId,
          loreEntries: withLorebook ? card.loreEntries : [],
          lorebookEmbeddedCount: card.loreEntries.length,
          sourceName: path.basename(resolvedPath),
          importedAt: new Date().toISOString(),
        }
        writeJson(cardFile(cardId, root), stored)
        ensureStory(cardId, 'main', root, { title: '主线' })
        const summary = summarizeCard(stored)
        return textResult(
          [
            `已导入角色卡 ${summary.name} → ${cardId}`,
            `规格 ${summary.spec}｜开场白 ${summary.greetings} 条｜描述 ${summary.descriptionChars} 字`,
            `内嵌世界书条目 ${card.loreEntries.length} 条${lorebookId ? ` → 已另存为 ${lorebookId}` : withLorebook ? '' : '（按要求跳过导入，已从角色卡清除）'}`,
            `默认剧情 main 已就绪；数据根 ${cardDir(cardId, root)}`,
          ].join('\n'),
        )
      }),
    },
    {
      name: 'tavern_lorebook_write',
      description: '向共享世界书追加一条条目（不存在则新建世界书）。条目需有正文，非常驻条目至少要有一个关键词。',
      parameters: obj(
        {
          lorebookId: str({ description: '共享世界书 ID；省略时用角色内嵌世界书或新建' }),
          cardId: str({ description: '角色目录 ID，用于解析默认世界书' }),
          name: str({ description: '条目名，同名条目拒绝覆盖' }),
          keys: strList({ description: '主关键词列表' }),
          secondaryKeys: strList({ description: '次要关键词（selective 时必须同时命中）' }),
          content: str({ description: '条目正文' }),
          constant: bool({ description: '是否常驻（无条件注入）' }),
          order: num({ description: '插入顺序，默认 100' }),
        },
        ['name', 'content'],
      ),
      meta: { ...writeMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const explicitId = optionalString(args, 'lorebookId')
        let card = null
        try {
          card = loadCardDocument(resolveCardId(args, root), root)
        } catch {
          card = null
        }
        let book
        let targetId
        if (explicitId) {
          const document = readJson(lorebookFile(explicitId, root), null)
          if (!document) throw new Error(`未找到世界书 ${explicitId}`)
          book = normalizeLorebook(document, explicitId)
          targetId = explicitId
        } else if (card) {
          const cardLorebookId = typeof card.lorebookId === 'string' ? card.lorebookId : ''
          const shared = cardLorebookId ? readJson(lorebookFile(cardLorebookId, root), null) : null
          if (shared) {
            book = normalizeLorebook(shared, cardLorebookId)
            targetId = cardLorebookId
          } else {
            const cardId = card.cardId || resolveCardId(args, root)
            targetId = cardLorebookId || `${slug(card.name)}-${String(cardId).split('-').pop() || 'book'}`
            book = normalizeLorebook(
              { id: targetId, name: card.lorebookName || `${card.name} 的世界书`, entries: card.loreEntries || [] },
              targetId,
            )
          }
        } else {
          const name = optionalString(args, 'name') || '世界书'
          targetId = `${slug(name)}-lorebook`
          book = normalizeLorebook(null, name)
        }
        const { book: updated, entry } = addLoreEntry(book, {
          name: requireString(args, 'name'),
          keys: Array.isArray(args.keys) ? args.keys : [],
          secondaryKeys: Array.isArray(args.secondaryKeys) ? args.secondaryKeys : [],
          content: requireString(args, 'content'),
          constant: args.constant === true,
          order: Number(args.order) || 100,
        })
        writeJson(lorebookFile(targetId, root), { ...updated, id: targetId })
        let boundNote = ''
        if (card) {
          const cardId = card.cardId || resolveCardId(args, root)
          writeJson(cardFile(cardId, root), { ...card, cardId, lorebookId: targetId, loreEntries: [] })
          if (card.lorebookId !== targetId) boundNote = `，已把角色卡 ${cardId} 绑定到该书（内嵌条目已归入共享世界书）`
        }
        return textResult(
          `已写入世界书 ${targetId} 条目「${entry.name}」（id=${entry.id}，关键词 ${entry.keys.join('、') || '常驻'}，共 ${updated.entries.length} 条）${boundNote}。`,
        )
      }),
    },
    {
      name: 'tavern_memory_write',
      description:
        '写入一条长期记忆。正文建议 200 字以内，只记事实与关系/状态变化。高度相似时应改用 tavern_memory_update。检索层下一轮才更新；写完后仍须输出扮演正文。',
      parameters: obj(
        {
          body: str({ description: '记忆正文' }),
          tags: strList({ description: '标签（可选）' }),
          keys: strList({ description: '触发关键词（可选）。人名、物名各写一项；检索按字面匹配' }),
          cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }),
          storyId: str({ description: '剧情 ID；省略时用唯一剧情或主剧情 main' }),
        },
        ['body'],
      ),
      meta: { ...writeMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const storyId = resolveStoryId(args, root, { create: true })
        ensureStory(cardId, storyId, root)
        const paths = storyPaths(cardId, storyId, root)
        const current = readJson(paths.memory, null)
        const { memory, entry, duplicate } = addMemory(current, {
          body: requireString(args, 'body'),
          tags: Array.isArray(args.tags) ? args.tags : [],
          keys: Array.isArray(args.keys) ? args.keys : [],
        })
        if (duplicate) return textResult(`记忆已存在，未重复写入：${entry.id}（剧情 ${cardId}/${storyId}，共 ${memory.entries.length} 条）`)
        writeJson(paths.memory, memory)
        return textResult(`已写入记忆 ${entry.id}（剧情 ${cardId}/${storyId}，共 ${memory.entries.length} 条）：${entry.text.slice(0, 120)}`)
      }),
    },
    {
      name: 'tavern_memory_update',
      description: '更新一条已有记忆（正文/标签/关键词）。标签与关键词为并入语义（取并集）；ID 与创建时间不变。',
      parameters: obj(
        {
          id: str({ description: '记忆条目 id' }),
          body: str({ description: '新正文（可选）' }),
          tags: strList({ description: '追加标签（可选）' }),
          keys: strList({ description: '追加关键词（可选）' }),
          cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }),
          storyId: str({ description: '剧情 ID；省略时用唯一剧情或主剧情 main' }),
        },
        ['id'],
      ),
      meta: { ...writeMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const storyId = resolveStoryId(args, root)
        const paths = storyPaths(cardId, storyId, root)
        const current = readJson(paths.memory, null)
        if (!current) throw new Error(`剧情 ${cardId}/${storyId} 还没有记忆文件`)
        const updated = updateMemory(current, {
          id: requireString(args, 'id'),
          ...(typeof args.body === 'string' ? { body: args.body } : {}),
          ...(Array.isArray(args.tags) ? { tags: args.tags } : {}),
          ...(Array.isArray(args.keys) ? { keys: args.keys } : {}),
        })
        writeJson(paths.memory, updated.memory)
        return textResult(`已更新记忆 ${updated.entry.id}：${updated.entry.text.slice(0, 120)}`)
      }),
    },
    {
      name: 'tavern_worldstate_update',
      description:
        '记录一条世界状态变化（剧情中已确定发生的事实）。type：add=新增事实；update=更新某条已记录事实（需给 ref=该条的 uid）；invalidate=宣告某条事实失效（需给 ref）。下一轮起进入上下文；同轮写完仍须输出扮演正文。',
      parameters: obj(
        {
          type: str({ description: '变化类型', enum: ['add', 'update', 'invalidate'] }),
          content: str({ description: '变化内容（当前状态描述）' }),
          ref: str({ description: '指向已记录事实的 uid（update/invalidate 必填）' }),
          keys: strList({ description: '触发关键词（可选）' }),
          expiresAt: str({ description: '过期时间 ISO 字符串（可选，默认不过期）' }),
          cardId: str({ description: '角色目录 ID；只有一张卡时可省略' }),
          storyId: str({ description: '剧情 ID；省略时用唯一剧情或主剧情 main' }),
        },
        ['type', 'content'],
      ),
      meta: { ...writeMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const type = requireString(args, 'type')
        if (!['add', 'update', 'invalidate'].includes(type)) throw new Error('invalid-args：type 只支持 add / update / invalidate')
        const content = requireString(args, 'content')
        const ref = optionalString(args, 'ref')
        if (type !== 'add' && !ref) throw new Error(`invalid-args：type=${type} 需要提供 ref`)
        const rawExpires = optionalString(args, 'expiresAt')
        let expiresAt = null
        if (rawExpires) {
          const ISO = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/
          if (!ISO.test(rawExpires)) throw new Error(`invalid-args：expiresAt=${rawExpires} 不是 ISO 时间（如 2026-05-01 或 2026-05-01T12:00:00Z）`)
          const parsed = Date.parse(rawExpires.replace(' ', 'T'))
          if (Number.isNaN(parsed)) throw new Error(`invalid-args：expiresAt=${rawExpires} 不是可解析的 ISO 时间`)
          if (parsed <= Date.now()) throw new Error(`invalid-args：expiresAt=${rawExpires} 已经过去，写入后不会生效；不需要过期时省略该参数`)
          expiresAt = rawExpires
        }
        const cardId = resolveCardId(args, root)
        const storyId = resolveStoryId(args, root, { create: true })
        ensureStory(cardId, storyId, root)
        const paths = storyPaths(cardId, storyId, root)
        const current = readWorldState(cardId, storyId, root)
        const state = { ...current.state }
        const refKey = ref || `fact-${current.deltas.length + 1}`
        if (type === 'update' || type === 'invalidate') {
          const known = Object.keys(state).includes(refKey)
          const knownDelta = current.deltas.some((delta) => delta.ref === refKey || delta.id === refKey)
          if (!known && !knownDelta) throw new Error(`not-found：ref=${ref} 不指向已记录的世界状态事实，先用 type=add 记录该事实`)
          if (Object.keys(state).includes(refKey)) {
            if (type === 'update') state[refKey] = content
            else delete state[refKey]
          }
        } else {
          state[refKey] = content
        }
        const delta = {
          id: `delta-${current.deltas.length + 1}`,
          type,
          ref: refKey,
          content,
          keys: Array.isArray(args.keys) ? args.keys.filter((key) => typeof key === 'string' && key.trim()).map((key) => key.trim()) : [],
          expiresAt,
          at: new Date().toISOString(),
        }
        writeJson(paths.worldstate, { version: 1, state, deltas: [...current.deltas, delta] })
        const lines = worldStateLines({ state })
        return textResult(
          `已记录世界状态 id=${delta.id} type=${type} ref=${refKey}（${cardId}/${storyId}，共 ${current.deltas.length + 1} 条变更）${expiresAt ? `，${expiresAt} 过期` : ''}\n当前事实：\n${lines.map((line) => `- ${line}`).join('\n') || '-（无生效事实）'}`,
        )
      }),
    },
    {
      name: 'tavern_story_fork',
      description: '为一条剧情创建独立分支：复制记忆、世界状态与变更日志到新剧情，之后两条剧情互不影响。',
      parameters: obj(
        {
          cardId: str({ description: '角色目录 ID' }),
          fromStoryId: str({ description: '来源剧情 ID' }),
          newStoryId: str({ description: '新剧情 ID，已存在时拒绝覆盖' }),
        },
        ['fromStoryId', 'newStoryId'],
      ),
      meta: { ...writeMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const fromStoryId = requireString(args, 'fromStoryId')
        const newStoryId = requireString(args, 'newStoryId')
        const source = readStoryMeta(cardId, fromStoryId, root)
        if (!source) throw new Error(`来源剧情 ${fromStoryId} 不存在`)
        const result = forkStory(cardId, fromStoryId, newStoryId, root)
        return textResult(
          `已从 ${fromStoryId} 分支到 ${newStoryId}（${result.stats.files} 文件 / ${result.stats.bytes} 字节）。\n分支剧情独立持有记忆与世界状态；来源剧情保持不变。`,
        )
      }),
    },
    {
      name: 'tavern_story_remove',
      description: '删除一条剧情（含记忆与世界状态）。不可恢复，仅用于用户明确要求清理时调用。',
      parameters: obj(
        {
          cardId: str({ description: '角色目录 ID' }),
          storyId: str({ description: '要删除的剧情 ID' }),
        },
        ['storyId'],
      ),
      meta: { ...mutateMeta },
      execute: guard(async (args) => {
        const root = dataRoot()
        const cardId = resolveCardId(args, root)
        const storyId = requireString(args, 'storyId')
        const paths = storyPaths(cardId, storyId, root)
        if (!exists(paths.dir)) throw new Error(`剧情 ${cardId}/${storyId} 不存在`)
        const stats = storyStats(cardId, storyId, root)
        rmSync(paths.dir, { recursive: true, force: true })
        return textResult(`已删除剧情 ${cardId}/${storyId}（原 ${stats?.files ?? 0} 文件 / ${stats?.bytes ?? 0} 字节）。`)
      }),
    },
  ]
}

/* -------------------------------------------------------------------------- */
/* 插件入口                                                                    */
/* -------------------------------------------------------------------------- */

export const main = {
  name,
  inject,
  apply(ctx) {
    for (const tool of buildTools()) {
      ctx.tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        meta: tool.meta,
        execute: tool.execute,
      })
    }
    let body = ''
    try {
      body = readFileSync(SKILL_PATH, 'utf8')
    } catch {
      body = '# Tavern\n\n角色卡与世界书数据在 AGH_HOME/tavern，用 tavern_* 工具读写。'
    }
    ctx.skills.register({
      name: 'tavern-roleplay',
      description: '用 Tavern 角色卡跑一段剧情：导入卡、查世界书、检索记忆、写世界状态并组装上下文。',
      body,
    })
    ctx.logger?.info?.('agh-liketavern: 已注册 Tavern 工具与 skill', {
      dataRoot: dataRoot(),
      tools: buildTools().map((tool) => tool.name),
    })
  },
}

export default main
