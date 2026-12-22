# agh-liketavern

Tavern 剧情模式：把 SillyTavern 角色卡（PNG / JSON）、世界书、长期记忆、世界状态与剧情分支
做成 AGH 上的十五个工具加一个 skill。数据落在会话工作目录下的 `.agh-tavern/`
（可用 `AGH_TAVERN_HOME` 覆盖），不读写宿主私有目录。

源包是面向宿主 Web UI 的完整插件（设置页、remote 方法、五个前端插槽、会话生命周期挂钩、
EJS 模板与 QuickJS 沙箱、互动卡 iframe、WAL/回滚、备份与 doctor 子命令）。本次转换保住的
是**数据层与工具契约**，而不是像素：

- 角色资产共享、剧情状态隔离的目录结构；
- 角色卡解析（PNG `chara` / `ccv3` 文本块、V1/V2/V3 JSON、内嵌世界书）；
- 世界书命中规则（主关键词、`selective` 次要关键词、`constant` 常驻、`order` 顺序、递归深度 2）；
- BM25 长期记忆检索，写入去重与修订；
- 世界状态按 `add` / `update` / `invalidate` 记录，带 `ref` 指向与可选 ISO `expiresAt`；
- 剧情分支为独立快照；每轮可冻结一份按预算截断的上下文块（`tavern_prompt_build`）。

明确未迁移（本候选的实现取舍，不是 AGH 缺少这些面）：Web 设置页与五个客户端 slot 的 React 渲染、
宿主会话投影线程与模型适配器、EJS/QuickJS 模板沙箱、互动卡 iframe、WAL 与事务回滚、
备份 / doctor 命令行。AGH 的 slots / hooks / services 面存在，但源包的客户端依赖宿主的
remote 协议与组件库，无法直接搬迁；本插件也没有注册这些面，所以 `inject` 只声明 `tools` 与 `skills`，
并且**不会**自动把 Tavern 上下文注入每一轮，需要在需要时调用 `tavern_prompt_build`。

## 工具

只读（`isReadOnly: true`，不联网、不改文件）：

| 工具 | 作用 |
| --- | --- |
| `tavern_card_list` | 列出角色卡与各自的剧情数量 |
| `tavern_card_read` | 读一张卡的设定、开场白、系统提示与剧情列表 |
| `tavern_lore_read` | 按 `uid` / `query` / `source` / `topK` 读世界书条目，或看目录 |
| `tavern_memory_search` | BM25 检索当前剧情记忆（只需 `query`） |
| `tavern_story_list` | 列出剧情、记忆条数与文件占用 |
| `tavern_asset_list` | 列出数据根内的角色卡、共享世界书、剧情与可读文本资产 |
| `tavern_asset_read` | 按 `path` / `preset` / `presetIdentifier` 读文本资产 |
| `tavern_prompt_build` | 组装本轮上下文块并给出分节统计 |

写入（`isReadOnly: false`）：

| 工具 | 作用 |
| --- | --- |
| `tavern_card_import` | 导入 PNG / JSON 角色卡；内嵌世界书另存为共享世界书并绑定 |
| `tavern_lorebook_write` | 向世界书追加条目，并把它设为该角色卡的共享世界书 |
| `tavern_memory_write` | 写入记忆（`body` / `tags` / `keys`；正文重复则拒绝） |
| `tavern_memory_update` | 修订正文，`tags` / `keys` 取并集 |
| `tavern_worldstate_update` | `add` / `update` / `invalidate` 一条世界状态事实 |
| `tavern_story_fork` | 复制剧情为独立分支 |
| `tavern_story_remove` | 删除剧情（`isDestructive: true`，不可恢复） |

## 数据布局

```
$AGH_TAVERN_HOME 或 <工作目录>/.agh-tavern/
├── characters/<cardId>/card.json
│   └── stories/<storyId>/{meta.json, memory.json, worldstate.json}
└── lorebooks/<lorebookId>.json
```

`cardId` = 净化名 + 内容摘要（sha256 前 8 位），同名不同内容的卡不会互相覆盖。
所有写入都是「同目录临时文件 + rename」的原子替换。

## 限制

- 角色卡单文件上限 16 MB；PNG 文本块解压上限单块 4 MB、累计 8 MB（压缩炸弹防御）。
- `tavern_asset_read` 只读数据根内的 `json/md/txt/yaml`，拒绝 `..` 越界与 WAL / 图片。
- `tavern_card_import` 只读工作目录或数据根内的文件，不读任意宿主绝对路径。
- 世界书递归只做 2 层，与上游默认一致；不做 token 级计数，预算按字符计。
- 写入不是并发安全的：同一数据目录不要并行跑多条写入链。

## 许可

MIT，沿用源包的 `LICENSE`。
