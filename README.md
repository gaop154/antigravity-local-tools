# antigravity-local-tools 使用文档

面向 Antigravity CLI（`agy`）的独立本地跨会话记忆、历史只读归档、MCP stdio 服务与后台增量提炼工具。

- **运行环境**：Node.js `>= 22.23.1`（仅用内置 `node:sqlite` + FTS5 trigram，零第三方 npm 依赖）。
- **物理隔离**：
  - 源码目录：`C:\idealProject\github\antigravity-local-tools`
  - 数据目录（默认）：`C:\Users\admin1\.local\share\antigravity-local-tools\`（含 `memory.db` 与 `archives\`，可用 `--data` 覆盖）
  - 私密配置（默认）：`C:\Users\admin1\.config\antigravity-local-tools\config.json`（可用环境变量 `AGY_MEMORY_CONFIG` 覆盖；不回读 Pi `models.json`）
- **源数据只读**：归档通过 SQLite `backup()` 完成，绝不修改或删除原 Pi / Magic Context 目录与数据库。

---

## 一、快速启用（3 步）

### 第 1 步：创建私密模型配置

创建 `C:\Users\admin1\.config\antigravity-local-tools\config.json`，填入本地摘要接口与 API Key：

```json
{
  "model": {
    "url": "http://localhost:8080/v1/messages",
    "id": "glm-5.3-flash",
    "apiKey": "<你的本地模型接口 API Key>",
    "timeoutMs": 30000
  },
  "budgetTokens": 4000
}
```

> 请勿将该文件提交到任何 Git 仓库或归档目录中。后台提炼采用纯文本请求，不向模型暴露任何工具权限。

### 第 2 步：在 Antigravity 全局配置注册 Hooks（对所有项目生效）

编辑 `C:\Users\admin1\.gemini\config\hooks.json`（若已有其他 hook，合并到顶层对象中）：

```json
{
  "local-memory": {
    "SessionStart": [
      {
        "type": "command",
        "command": "node C:\\idealProject\\github\\antigravity-local-tools\\runtime.cjs hook",
        "timeout": 10
      }
    ],
    "PreInvocation": [
      {
        "type": "command",
        "command": "node C:\\idealProject\\github\\antigravity-local-tools\\runtime.cjs hook",
        "timeout": 10
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "node C:\\idealProject\\github\\antigravity-local-tools\\runtime.cjs hook",
        "timeout": 10
      }
    ]
  }
}
```

三个生命周期的作用：
- `SessionStart`：新会话启动时，按当前仓库（支持 git worktree 归并，与 Magic Context `git:<首提交SHA>` 一致）注入预算内的有效记忆与全局用户偏好。
- `PreInvocation`：每轮调用模型前，按最新用户消息做关键词补充召回，并按 `step_index` 去重，同一轮不重复注入。
- `Stop`：本轮结束后，增量扫描 `transcript_full.jsonl` 已落盘的完整行并拉起独立后台 worker 提炼新记忆，不阻塞终端交互。

### 第 3 步：在 Antigravity 全局配置注册 MCP 工具

编辑 `C:\Users\admin1\.gemini\config\mcp_config.json`：

```json
{
  "mcpServers": {
    "local-memory": {
      "command": "node",
      "args": [
        "C:\\idealProject\\github\\antigravity-local-tools\\runtime.cjs",
        "mcp"
      ]
    }
  }
}
```

保存后**重启 `agy` 会话**即可全局生效。

---

## 二、日常使用方式

### 1. 自动跨会话记忆（无需手动操作）
- 启动任意 Git 仓库的 `agy` 会话，自动加载该项目 + 全局有效记忆。
- 结束对话后，后台 worker 自动从增量会话记录中提炼事实/规则并写入 `memory.db`（带来源 ID 追溯）。
- 如项目中存在权威规范（如 `.trellis/spec/`、`AGENTS.md`），以项目规范为准，注入的记忆标记为参考（advisory）。

### 2. 通过 MCP 工具主动查询与维护记忆

在 `agy` 对话中可直接让助手调用以下 6 个工具（所有工具均强制显式传入 `project`，防止跨项目串台）：

| MCP 工具 | 用途 | 必填参数 | 常用可选参数 |
| --- | --- | --- | --- |
| `memory_search` | 关键词检索有效记忆与原文（支持 3+ 字 FTS5 trigram 与 1-2 字中文回退） | `project`, `query` | `include_inactive`（含已归档/替代）, `limit` |
| `memory_read` | 按 ID 查看单条记忆或原始来源正文 | `project`, `type` (`memory`/`source`), `id` | — |
| `memory_write` | 写入新记忆（强制有来源证据或用户指令） | `project`, `content` | `category`, `kind` (`fact`/`note`), `source_ids`, `user_instruction` |
| `memory_correct` | 纠正旧记忆（原子将旧条目标为 `superseded` 并写入新版本） | `project`, `target_id`, `content` | `category`, `source_ids`, `user_instruction` |
| `memory_archive` | 归档失效记忆（保留原记录与来源，不物理删除） | `project`, `target_id` | `user_instruction`, `source_ids`, `reason` |
| `memory_status` | 查看指定项目的来源数、记忆状态、后台作业与失败记录 | `project` | — |

常用对话指令示例：
- “帮我在当前项目记忆里查一下关于 `Trellis` 的历史决策”
- “记住：本项目后端用 JDK21，前端用 pnpm”
- “把记忆 #416 纠正为：……（原因：……）”
- “归档已经过时的记忆 #123”

---

## 三、历史迁移与常用 CLI 命令

所有命令均在 PowerShell 5.1 下直接运行（无需 `cd`）：

### 1. 只读归档原 Magic Context 与 Pi 历史

```powershell
node C:\idealProject\github\antigravity-local-tools\runtime.cjs archive `
  --db C:\Users\admin1\.local\share\cortexkit\magic-context\context.db `
  --sessions C:\Users\admin1\.pi\agent\sessions `
  --identities C:\Users\admin1\.local\share\cortexkit\magic-context\project-identities `
  --dest C:\Users\admin1\.local\share\antigravity-local-tools\archives\final-2026-12-04 `
  --source-version pi-magic-context
```

### 2. 校验归档完整性（SHA-256 + SQLite `integrity_check`）

```powershell
node C:\idealProject\github\antigravity-local-tools\runtime.cjs verify `
  --archive C:\Users\admin1\.local\share\antigravity-local-tools\archives\final-2026-12-04
```

### 3. 幂等导入到独立记忆库（可重复执行，不产生重复行）

```powershell
node C:\idealProject\github\antigravity-local-tools\runtime.cjs import `
  --data C:\Users\admin1\.local\share\antigravity-local-tools `
  --archive C:\Users\admin1\.local\share\antigravity-local-tools\archives\final-2026-12-04
```

> 说明：原始 Pi 会话 JSONL（含全部 `toolResult`）会完整保存在归档目录供追溯；SQLite FTS5 仅索引 `user`/`assistant` 对话、历史记忆、笔记与摘要分区，防止数百 MB 工具输出撑爆检索索引。

### 4. 查看全局或单项目记忆库状态

```powershell
# 查看全库汇总与失败作业
node C:\idealProject\github\antigravity-local-tools\runtime.cjs status `
  --data C:\Users\admin1\.local\share\antigravity-local-tools

# 查看指定仓库状态
node C:\idealProject\github\antigravity-local-tools\runtime.cjs status `
  --data C:\Users\admin1\.local\share\antigravity-local-tools `
  --project C:\idealProject\xizhao\xizhao-design-project
```

### 5. 手动触发单次后台提炼（排障用）

```powershell
node C:\idealProject\github\antigravity-local-tools\runtime.cjs worker `
  --data C:\Users\admin1\.local\share\antigravity-local-tools `
  --cwd C:\idealProject\xizhao\xizhao-design-project `
  --conversation <conversationId> `
  --transcript <transcript_full.jsonl路径>
```

### 6. 运行语法检查与单元测试

```powershell
npm --prefix C:\idealProject\github\antigravity-local-tools run check
npm --prefix C:\idealProject\github\antigravity-local-tools test
```

---

## 四、排障与回退

### 常见问题排查
1. **后台提炼未写入新记忆**：
   - 执行 `status` 命令查看 `failed_jobs`：若 `last_error` 为 `extraction_failed`，通常是本地模型服务 `http://localhost:8080/v1/messages` 未启动、超时或 `config.json` 中 `apiKey` 缺失/错误（返回 HTTP 401）。
   - 失败时不会推进字节游标，修好模型配置后下次 `Stop` 或手动跑 `worker` 会自动从断点补提炼。
2. **检索返回 `embedding_status: "degraded_keyword_only"`**：
   - 正常状态。当前以关键词/FTS5 trigram + 1-2 字中文回退作为必备主路径，向量检索缺席不会导致原文或记忆丢失。
3. **跨 worktree 是否共享记忆**：
   - 共享。Git 仓库按首提交 SHA 生成 `git:<root-commit-sha>`，同一仓库的主目录与所有 worktree 解析到同一个 `project_id`，且与原 Magic Context 导入数据无缝对齐。

### 停用与回退
- **临时停用**：在 `C:\Users\admin1\.gemini\config\hooks.json` 的 `"local-memory"` 下添加 `"enabled": false`；如需同时停用工具，将 `mcp_config.json` 中 `"local-memory"` 移除并重启 `agy`。
- **数据安全**：源 Pi 目录（`~/.pi`）与 Magic Context 数据库（`~/.local/share/cortexkit/magic-context/context.db`）全程未改动，随时可继续使用；新库与归档目录保留在 `C:\Users\admin1\.local\share\antigravity-local-tools\` 供只读查询。

---

## 五、边界与非目标

- 不替代或改写模型实时上下文（Antigravity hooks 仅追加 `injectSteps`，不支持 Magic Context 的实时上下文压缩替换）。
- 不实现定时 Dreamer 或原版条件笔记定时器（历史条件笔记的内容、原状态与 `surface_condition` 完整保留在元数据中）。
- 正式停用 Pi 写入后，建议再执行一次 `archive` → `verify` → `import`，把最后一段增量历史完整并入新库。
