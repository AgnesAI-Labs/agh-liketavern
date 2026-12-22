---
name: tavern-roleplay
description: 用 Tavern 角色卡跑一段剧情——导入卡、查世界书、检索与写入长期记忆、记录世界状态、维护剧情分支，并把本轮上下文组装成一份可检查的提示词块。
---

# Tavern 剧情模式

这套工具把「角色资产共享、剧情状态隔离」落到会话工作目录的文件数据仓里：

```
<工作目录>/.agh-tavern/            （可用 AGH_TAVERN_HOME 覆盖）
├── characters/<cardId>/card.json
│   └── stories/<storyId>/         一条剧情：meta.json / memory.json / worldstate.json
└── lorebooks/<lorebookId>.json    共享世界书
```

`cardId` = 净化名 + 内容摘要，同名不同内容的卡不会互相覆盖。同一张卡可以并行跑多条剧情，
剧情之间互不可见，分支是整目录复制。

## 一轮的标准顺序

1. **找卡**：`tavern_card_list`。多张卡时必须显式传 `cardId`。
2. **读卡**：`tavern_card_read`，确认开场白、系统提示与本局设定。
3. **查设定**：`tavern_lore_read`。已知条目就传 `uid`，只知关键词传 `query`（配 `topK`），
   完全不知道有什么的时候不带参数看目录。只查需要的，不要整本倾倒。
   可选 `source`：`global`（共享世界书）/ `character`（角色内嵌世界书）。
4. **查记忆**：`tavern_memory_search` 只要求 `query`（可选 `topK`、`cardId`、`storyId`）。
5. **组装**：`tavern_prompt_build` 把角色设定、命中世界书、检索记忆、世界状态与导演指令拼成一份
   按预算截断的文本块。AGH 不会自动注入本插件的上下文，所以需要把它当成「模型该看到的设定底稿」，
   再叠加真实对话历史。
6. **写事实**：只有出现可复用、跨轮需要的事实才落盘，见下面三张表。

## 什么时候写、写到哪里

| 事实类型 | 工具 | 说明 |
| --- | --- | --- |
| 人物关系、承诺、暗号、已发生的关键事件 | `tavern_memory_write`（`body` + 可选 `tags` / `keys`） | 一条一个事实，正文写成可独立读懂的句子；`keys` 写人名、物名，检索按字面匹配 |
| 已有的记忆说错了或需要补充 | `tavern_memory_update`（`id` + 可选 `body` / `tags` / `keys`） | `tags` 与 `keys` 是并入语义（取并集） |
| 剧情中已确定发生的事实、世界状态变化 | `tavern_worldstate_update`（`type` = `add` / `update` / `invalidate`，`content`，`update` 与 `invalidate` 必带 `ref`） | `ref` 用第一次 `add` 返回的 uid；`expiresAt` 只接受 ISO 时间 |
| 世界的静态设定（地点、组织、规则） | `tavern_lorebook_write` | 进共享世界书，用关键词触发，不占每轮记忆预算 |

三条纪律：

- **不要每轮都写。** 只有「模型下一轮会忘、但必须知道」的事实才落盘。
- **不要用记忆代替设定。** 设定属于世界书；记忆只记本局发生过什么。
- **写记忆前先搜一遍。** 完全重复的正文会被拒绝；相近的正文应该 `tavern_memory_update` 而不是再加一条。

## 分支与重新生成

用户想「换一种回答」「回退到某层」「保留这一轮，舍弃之后的情节」时：

1. `tavern_story_fork`：从当前剧情复制一条分支（`fromStoryId` → `newStoryId`）。
2. 之后所有记忆与世界状态写入都传新 `storyId`；来源剧情保持原样，用户随时可以回去。
3. 分支名建议带上用途与序号，例如 `main-b2-重新表白`。

分支是快照，不是「撤销原会话」。永远不要为了分支去改写或删除来源剧情。

## 读原始资产

- `tavern_asset_list`：列出数据根内所有可读文本资产与共享世界书。
- `tavern_asset_read`：`path` 读单个文件（相对数据根）；`preset: "list"` 看目录；
  `presetIdentifier` 按目录返回的完整相对路径精确读取。只读 `json/md/txt/yaml`，不读 WAL 与图片。

## 失败与边界

- 数据根默认 `<工作目录>/.agh-tavern`，可用 `AGH_TAVERN_HOME` 覆盖；工具返回里会打印实际路径。
- `tavern_card_import` 只读取工作目录或数据根内的 `.png` / `.json` 角色卡；单文件上限 16 MB，
  PNG 解压上限 4 MB。解析失败会给出原因，不要凭猜继续。
- `importLorebook: false` 会把内嵌世界书整段丢弃（角色卡里也不留），之后可用 `tavern_lorebook_write` 重建。
- 世界状态 `ref` 必须在已记录的事实里，未知 `ref` 会报 `not-found`。
- 写工具都不是并发安全的：同一数据目录不要并行跑两条写入链。
- `tavern_story_remove` 是不可恢复的删除，只在用户明确要求清理时调用，并先回报将删除的文件数与字节数。
