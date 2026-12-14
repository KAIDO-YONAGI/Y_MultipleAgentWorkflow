# MAW 多会话协作

包名 `dsh-maw-coordination`。DSH 在文件工具调用内协调 `edit`、`write`。普通编辑无需额外模型请求、独立进程或逐次申请。多个 DSH 会话及使用同一数据库的 CLI 客户端共享租约、任务、工作树和编辑器记录。

## 安装

| 来源 | 方式 |
|---|---|
| 插件市场 | 搜索 MAW 多会话协作，一键安装 |
| 本地目录 | 在插件管理器添加 `plugins/dsh-maw` |
| GitHub 子目录 | `pnpm --dir <profile> add dsh-maw-coordination@github:KAIDO-YONAGI/Y_MultipleAgentWorkflow#path:/plugins/dsh-maw` |

包内自带 `skills/multiple-agent-workflow-config`，安装后无需仓库其余目录。仓库内开发时优先读取包内副本；改动通用 Skill 后执行 `npm run sync:skill` 重新生成，`npm test` 会校验副本与 `src/skills/multiple-agent-workflow-config` 一致。

| 入口 | 用途 |
|---|---|
| `/multiple-agent-workflow-config` | 项目工作流配置、知识路由和模板初始化 |
| `/maw-coordinate` | [共享命令与冲突处置](docs/coordinate.md) |
| `/maw on`、`/maw off` | 在当前项目根启用或关闭自动文件协调，跨会话生效 |
| 输入区 MAW 或 `/maw` | 查看当前目录登记的状态、会话 ID 和收尾结果。面板按需刷新，每次查询产生一条命令记录 |
| `/maw audit` | 只读检查当前目录和会话 |
| `/maw finish` | 执行与轮次结束相同的收尾规则 |

默认 `roots` 为空。固定根目录可在安装前配置，始终启用。动态开关以目录为单位，嵌套项目优先匹配最深根目录。目录链接使用 DSH 文件服务解析的目标，项目外共享目录需单独纳入。切换协调协议前核对所有旧租约。保留旧版 WorkingAgent 文本登记的项目仍执行原脚本规则。

## 快路径与等待

采用用户目录下 `.maw/coordination/maw-v1.sqlite`，`MAW_STATE_DIR` 可指定统一目录。进程共享本地数据库，所有者标识遵循协作约定。不同目录的同名文件独立。父子路径在有写操作时冲突，读读并行。命名资源按项目划分，机器、运行时、Unity 资源跨项目协调。多资源整组申请，同一冲突范围按申请顺序处理。工具调用超时默认 3000 毫秒，`waitMs` 允许 1 到 60000。等待时保留原始版本条件。`MAW: file changed` 要求重读，`MAW: file busy` 表示本次请求已退出等待。长任务、Shell、外部应用和其他编辑工具需显式租约。

## 每轮收尾

工具调用在 `finally` 释放临时占用。DSH 的 `session/event` 收到 `turn/end` 时检查该会话登记的所有项目，包括取消和失败。无登记项时直接结束。`scope: turn` 的请求到期释放，跨轮租约、正在写入的工具、未完成转交、未合入或有改动的工作树列入保留清单。`scaffold` 只创建专用临时目录，回收要求真实路径、目录身份和所有者一致，且目录为空、无租约。DSH 回收前还会检查本 Host 已加载会话的工作目录。独立 CLI 只能检查自身工作目录和已登记的资源。自动回收工作树还需要创建时指定 `autoRetire: true`、已合入并再次通过 Git 核验。项目初始化生成的 Router、日志和模板长期保留。进程强制退出后使用 `audit` 检查，疑似失活标记保留至明确确认。

## 跨客户端

在本目录使用 PowerShell 7 执行以下命令。其他客户端使用同一 JSON 协议。`watch` 每秒读取一次，变化时才输出，按 Ctrl+C 退出。

```powershell
@{owner='external-01';root=$PWD.Path;action='watch'} | ConvertTo-Json -Compress | node ./cli.js
```

Git 完整条件见[工作树说明](docs/worktrees.md)。Unity 实例复核与共享资产见[Unity 说明](docs/unity.md)。顶层会话通知使用可选的 GavinMo1 [dsh-session-mailbox 0.18.0](../../THIRD_PARTY_NOTICES.md)，共享记录决定实际任务归属。

## 本地验证

```powershell
node --test test/*.test.js
pwsh -NoProfile -File test/host.ps1
```

第二条命令在 DSH Desktop 环境运行，使用安装包中的 Cordis、技能注册表、DSH 工具管线和本地文件服务。测试提供会话对象及命令注册替身，比较启用前后各 100 次写入延迟。测试数据位于独立临时目录。
