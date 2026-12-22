/* 提示词组装：把角色设定、命中世界书、检索记忆与世界状态拼成一份固定顺序的上下文块。
 *
 * 上游每轮冻结一份完整提示词计划，资产编辑下一轮生效；这里做同样的事但不持有状态：
 * 输入是已落盘的卡、世界书、剧情记忆与世界状态，输出是纯文本块与分节字数统计。
 * 总预算与单节上限都可配，超出时按节截断并显式标注，绝不静默丢内容。
 */

import { matchLorebook } from './lore.mjs'
import { searchMemory } from './memory.mjs'

const DEFAULT_BUDGET = 6000

function clip(text, limit) {
  const body = String(text ?? '').trim()
  if (body.length <= limit) return body
  return `${body.slice(0, Math.max(0, limit - 12))}…（已截断）`
}

function flattenState(state, prefix = '', out = []) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return out
  for (const [key, value] of Object.entries(state)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) flattenState(value, path, out)
    else out.push(`${path} = ${Array.isArray(value) ? JSON.stringify(value) : String(value)}`)
  }
  return out
}

/** 世界状态一行摘要，供工具输出与提示词共用。 */
export function worldStateLines(document) {
  const lines = flattenState(document?.state || {})
  return lines.length > 0 ? lines : []
}

/**
 * 组装上下文块。
 * @param {object} input
 * @param {object} input.card 归一化角色卡
 * @param {object|null} input.lorebook 世界书（可为内嵌或共享）
 * @param {object|null} input.memory 剧情记忆文档
 * @param {object|null} input.worldstate 世界状态文档
 * @param {string} input.turnText 本轮用户输入 + 最近上下文，用于世界书命中
 * @param {number} input.budget 总字符预算
 */
export function buildContext({ card, lorebook = null, memory = null, worldstate = null, turnText = '', budget = DEFAULT_BUDGET }) {
  const total = Math.max(800, Math.min(Number(budget) || DEFAULT_BUDGET, 40000))
  const sections = []

  const persona = [
    `角色：${card?.name || '未命名'}`,
    card?.description ? `描述：\n${card.description}` : '',
    card?.personality ? `性格：${card.personality}` : '',
    card?.scenario ? `场景：${card.scenario}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  if (persona) sections.push({ title: '角色设定', text: persona, limit: Math.round(total * 0.45) })

  const lore = lorebook ? matchLorebook(lorebook, turnText, { budgetChars: Math.round(total * 0.3) }) : { activated: [], truncated: 0, scanned: 0 }
  if (lore.activated.length > 0) {
    const body = lore.activated.map((entry) => `[${entry.name}]\n${entry.content}`).join('\n')
    sections.push({ title: '世界书', text: body, limit: Math.round(total * 0.3), meta: { entries: lore.activated.length, truncated: lore.truncated } })
  }

  const recall = memory ? searchMemory(memory, turnText, { limit: 5, tokenBudget: Math.round(total * 0.2) }) : { hits: [], total: 0, mode: 'bm25' }
  if (recall.hits.length > 0) {
    const body = recall.hits.map((hit) => `- ${hit.text}${hit.sourceRef ? `（来源：${hit.sourceRef}）` : ''}`).join('\n')
    sections.push({ title: '长期记忆', text: body, limit: Math.round(total * 0.2), meta: { hits: recall.hits.length, total: recall.total } })
  }

  const stateLines = worldStateLines(worldstate)
  if (stateLines.length > 0) {
    sections.push({ title: '世界状态', text: stateLines.map((line) => `- ${line}`).join('\n'), limit: Math.round(total * 0.2) })
  }

  const directives = [card?.systemPrompt, card?.postHistoryInstructions].filter(Boolean).join('\n')
  if (directives) sections.push({ title: '导演指令', text: directives, limit: Math.round(total * 0.15) })

  let remaining = total
  const rendered = []
  for (const section of sections) {
    const allowance = Math.max(120, Math.min(section.limit, remaining))
    const body = clip(section.text, allowance)
    remaining -= body.length
    rendered.push({ title: section.title, text: body, chars: body.length, ...(section.meta ? { meta: section.meta } : {}) })
    if (remaining <= 120) break
  }

  const text = rendered.map((section) => `## ${section.title}\n${section.text}`).join('\n\n')
  return {
    text,
    sections: rendered.map((section) => ({ title: section.title, chars: section.chars, ...(section.meta ? { meta: section.meta } : {}) })),
    used: text.length,
    budget: total,
    loreScanned: lore.scanned,
    memoryTotal: recall.total,
  }
}
