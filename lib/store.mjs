/* 本地 Tavern 数据仓：目录布局、ID 生成、原子 JSON 读写与路径安全校验。
 *
 * 上游插件把角色资产放在宿主 home 下的独立目录，角色资产共享、剧情状态隔离。
 * 这里保留同一份目录语义（characters / stories / lorebooks），但改为 AGH 工具直接读写：
 *   <root>/characters/<cardId>/card.json
 *   <root>/characters/<cardId>/stories/<storyId>/{meta.json,memory.json,worldstate.json}
 *   <root>/lorebooks/<lorebookId>.json
 * root 默认落在 AGH_HOME/tavern，可用 AGH_TAVERN_HOME 覆盖，便于测试与隔离。
 * 所有写入先写临时文件再 rename，避免中断留下半个 JSON。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 数据根目录；显式环境变量优先，其次 AGH_HOME/tavern，最后 ~/.agh/tavern。 */
/* 数据根解析顺序：显式 AGH_TAVERN_HOME → 工作目录下的 .agh-tavern。
 * 不读取 AGH_HOME（宿主私有状态目录），也不落到 os.homedir()，
 * 插件数据只留在会话工作目录这个由宿主管理、用户可见的位置。
 */
export function dataRoot(env = process.env) {
  const explicit = typeof env.AGH_TAVERN_HOME === 'string' ? env.AGH_TAVERN_HOME.trim() : ''
  if (explicit) return path.resolve(explicit)
  return path.join(process.cwd(), '.agh-tavern')
}

export function charactersDir(root = dataRoot()) {
  return path.join(root, 'characters')
}

export function lorebooksDir(root = dataRoot()) {
  return path.join(root, 'lorebooks')
}

export function cardDir(cardId, root = dataRoot()) {
  return path.join(charactersDir(root), assertSegment(cardId, 'cardId'))
}

export function cardFile(cardId, root = dataRoot()) {
  return path.join(cardDir(cardId, root), 'card.json')
}

export function storiesDir(cardId, root = dataRoot()) {
  return path.join(cardDir(cardId, root), 'stories')
}

export function storyDir(cardId, storyId, root = dataRoot()) {
  return path.join(storiesDir(cardId, root), assertSegment(storyId, 'storyId'))
}

export function lorebookFile(lorebookId, root = dataRoot()) {
  return path.join(lorebooksDir(root), `${assertSegment(lorebookId, 'lorebookId')}.json`)
}

/** 目录名等单段标识：禁止分隔符、点段与空值，防止越出数据根。 */
export function assertSegment(value, field) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new Error(`${field} 不能为空`)
  if (text === '.' || text === '..' || /[/\\\0]/.test(text)) throw new Error(`${field} 含非法路径字符：${text}`)
  return text
}

/** 净化目录名：保留字母数字与汉字，其余折叠为单个连字符。 */
export function slug(text) {
  const raw = String(text ?? '')
    .normalize('NFKC')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return raw.slice(0, 48) || 'card'
}

export function shortHash(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 8)
}

/** 角色目录名 = 净化名 + 内容摘要；同名不同内容的卡不会互相覆盖。 */
export function makeCardId(name, seed) {
  return `${slug(name)}-${shortHash(seed ?? name)}`
}

export function randomId(prefix) {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export function readJson(file, fallback = null) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** 原子写 JSON：同目录临时文件 + rename，失败清理临时文件。 */
export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
  return file
}

/** 列出目录下的 .json 文件名（去掉扩展名），缺失目录返回空数组。 */
export function listJsonFiles(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -'.json'.length))
      .sort()
  } catch {
    return []
  }
}

/** 列出目录下的子目录名，缺失目录返回空数组。 */
export function listDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** 统计目录内文件数与字节数，用于分支快照回报。 */
export function dirStats(dir) {
  let files = 0
  let bytes = 0
  const walk = (current) => {
    let entries = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        files += 1
        try {
          bytes += fs.statSync(full).size
        } catch {}
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

/** 递归复制目录（剧情分支快照用），目标必须不存在。 */
export function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true })
  return to
}

export function exists(target) {
  return fs.existsSync(target)
}
