/* 角色卡解析：PNG 内嵌文本块（tEXt / zTXt / iTXt）与纯 JSON 卡统一归一化。
 *
 * 支持 SillyTavern 的 V1 扁平卡、V2/V3 规范卡（spec + data），字段集合与上游一致：
 * 角色描述、性格、场景、首条消息、可选开场白、系统提示、作者注释与内嵌世界书。
 * 第三方卡文件不可信：读入设字节上限，解压设输出上限（压缩炸弹防御），
 * 解析失败一律抛 CardParseError，消息给出原因而不是返回半张卡。
 */

import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const MAX_PNG_BYTES = 16 * 1024 * 1024
const MAX_JSON_CHARS = 8 * 1024 * 1024
const MAX_INFLATE_BYTES = 4 * 1024 * 1024

export class CardParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CardParseError'
  }
}

function toStr(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function toStrArr(value) {
  return Array.isArray(value) ? value.map(toStr).filter((item) => item !== '') : []
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPng(buffer) {
  if (buffer.length < 8) return false
  return PNG_SIGNATURE.every((byte, index) => buffer[index] === byte)
}

/** 逐块遍历 PNG，收集关键字命中的文本值；超限或结构损坏即报错。 */
function readPngTextChunks(buffer) {
  const found = new Map()
  let offset = 8
  let totalInflate = 0
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (length > buffer.length || dataEnd + 4 > buffer.length) {
      throw new CardParseError('PNG 块长度越界，文件可能已损坏')
    }
    const data = buffer.subarray(dataStart, dataEnd)
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const parsed = parseTextChunk(type, data, (bytes) => {
        totalInflate += bytes
        if (totalInflate > MAX_INFLATE_BYTES * 2) throw new CardParseError('PNG 文本块累计解压超过上限')
      })
      if (parsed && (parsed.keyword === 'chara' || parsed.keyword === 'ccv3')) {
        found.set(parsed.keyword, parsed.text)
      }
    }
    if (type === 'IEND') break
    offset = dataEnd + 4
  }
  return found
}

function parseTextChunk(type, data, charge) {
  const separator = data.indexOf(0)
  if (separator <= 0) return null
  const keyword = data.toString('latin1', 0, separator)
  if (type === 'tEXt') return { keyword, text: data.toString('latin1', separator + 1) }
  if (type === 'zTXt') {
    const body = data.subarray(separator + 2)
    const text = inflateChunk(body, charge)
    return { keyword, text: text.toString('latin1') }
  }
  // iTXt: keyword \0 flag method langTag \0 translatedKeyword \0 text
  const flag = data[separator + 1]
  let cursor = separator + 3
  const langEnd = data.indexOf(0, cursor)
  if (langEnd < 0) return null
  cursor = langEnd + 1
  const translatedEnd = data.indexOf(0, cursor)
  if (translatedEnd < 0) return null
  cursor = translatedEnd + 1
  const body = data.subarray(cursor)
  const text = flag === 1 ? inflateChunk(body, charge).toString('utf8') : body.toString('utf8')
  return { keyword, text }
}

function inflateChunk(body, charge) {
  charge(Math.min(body.length * 4 + 4096, MAX_INFLATE_BYTES))
  try {
    const out = inflateSync(body, { maxOutputLength: MAX_INFLATE_BYTES })
    return out
  } catch (error) {
    throw new CardParseError(`PNG 压缩文本块解压失败：${error?.message || error}`)
  }
}

/** 从 base64 文本解出卡的 JSON 对象。 */
function decodeCardJson(text, origin) {
  const trimmed = String(text || '').trim()
  if (!trimmed) throw new CardParseError(`${origin} 中没有卡数据`)
  let jsonText = trimmed
  if (!trimmed.startsWith('{')) {
    let buffer
    try {
      buffer = Buffer.from(trimmed, 'base64')
    } catch {
      throw new CardParseError(`${origin} 的 base64 数据无法解码`)
    }
    jsonText = buffer.toString('utf8')
  }
  if (jsonText.length > MAX_JSON_CHARS) throw new CardParseError('卡 JSON 超过 8 MB 上限')
  try {
    return JSON.parse(jsonText)
  } catch (error) {
    throw new CardParseError(`卡 JSON 解析失败：${error?.message || error}`)
  }
}

/** 内嵌世界书条目归一化（V2/V3 的 character_book.entries）。 */
function normalizeLoreEntries(raw) {
  if (!isRecord(raw)) return []
  const entries = Array.isArray(raw.entries) ? raw.entries : []
  const out = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const keys = toStrArr(entry.keys)
    const secondary = toStrArr(entry.secondary_keys)
    const content = toStr(entry.content)
    if (!content) continue
    out.push({
      name: toStr(entry.name) || toStr(entry.comment) || keys[0] || '未命名条目',
      keys,
      secondaryKeys: secondary,
      content,
      enabled: entry.enabled !== false,
      constant: entry.constant === true,
      selective: entry.selective !== false && secondary.length > 0,
      order: Number.isFinite(entry.insertion_order) ? entry.insertion_order : Number.isFinite(entry.order) ? entry.order : 100,
    })
  }
  return out.sort((a, b) => a.order - b.order)
}

/**
 * 解析角色卡字节。返回归一化角色卡 + 内嵌世界书；不认识的结构抛 CardParseError。
 * format 覆盖时按指定格式解析（'png' | 'json'），默认按文件签名判断。
 */
export function parseCharacterCard(buffer, { format = 'auto' } = {}) {
  if (!buffer || buffer.length === 0) throw new CardParseError('卡文件为空')
  if (buffer.length > MAX_PNG_BYTES) throw new CardParseError('卡文件超过 16 MB 上限')
  const wasPng = format === 'png' || (format === 'auto' && isPng(buffer))
  let raw
  if (wasPng) {
    if (!isPng(buffer)) throw new CardParseError('不是有效的 PNG 文件')
    const chunks = readPngTextChunks(buffer)
    const text = chunks.get('ccv3') ?? chunks.get('chara')
    if (!text) throw new CardParseError('PNG 中没有 chara/ccv3 文本块，可能不是角色卡')
    raw = decodeCardJson(text, 'PNG 文本块')
  } else {
    raw = decodeCardJson(buffer.toString('utf8'), 'JSON 卡')
  }
  return normalizeCard(raw, { png: wasPng })
}

/** 归一化卡对象；spec 为 chara_card_v2/v3 时内容在 data 下。 */
export function normalizeCard(raw, { png = false } = {}) {
  if (!isRecord(raw)) throw new CardParseError('卡根节点必须是 JSON 对象')
  const spec = toStr(raw.spec)
  const data = spec.startsWith('chara_card_v') && isRecord(raw.data) ? raw.data : raw
  const name = toStr(data.name).trim()
  if (!name) throw new CardParseError('卡缺少 name 字段')
  const book = isRecord(data.character_book) ? data.character_book : isRecord(data.characterBook) ? data.characterBook : null
  const loreEntries = normalizeLoreEntries(book)
  return {
    spec: spec || 'chara_card_v1',
    png,
    name,
    description: toStr(data.description),
    personality: toStr(data.personality),
    scenario: toStr(data.scenario),
    firstMessage: toStr(data.first_mes),
    exampleMessages: toStr(data.mes_example),
    systemPrompt: toStr(data.system_prompt),
    postHistoryInstructions: toStr(data.post_history_instructions),
    alternateGreetings: toStrArr(data.alternate_greetings),
    tags: toStrArr(data.tags),
    creator: toStr(data.creator),
    creatorNotes: toStr(data.creator_notes),
    characterVersion: toStr(data.character_version),
    lorebookName: book ? toStr(book.name) || `${name} 的内嵌世界书` : '',
    loreEntries,
  }
}

/** 角色卡摘要行，供列表与只读工具输出。 */
export function summarizeCard(card) {
  const greetings = 1 + (Array.isArray(card.alternateGreetings) ? card.alternateGreetings.length : 0)
  return {
    name: card.name,
    spec: card.spec,
    greetings,
    loreEntries: Array.isArray(card.loreEntries) ? card.loreEntries.length : 0,
    descriptionChars: String(card.description || '').length,
    creator: card.creator || '',
  }
}
