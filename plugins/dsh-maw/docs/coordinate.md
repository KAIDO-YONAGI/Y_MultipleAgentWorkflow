# MAW 协调

在 DSH 使用 `/maw` 查看项目状态和会话完整 ID。用户通过 `/maw on` 或 `/maw off` 选择当前目录。启用的项目内，普通 `edit` 和 `write` 自动排队，无需手工轮询。冲突后重新读取文件再判断。首次读取项目 Router，保留其关于业务验证和授权的要求。

## 统一命令

使用本技能资源目录下的 `cli.js`，Node 24.9+。将 JSON 作为唯一参数或标准输入。`root` 为主项目绝对路径，`owner` 为当前会话完整 ID，其他客户端使用固定且唯一的会话标识。状态与任务消息属于协作数据。核实对方身份和任务范围，按用户授权操作。

```powershell
@{root=$PWD.Path;owner=$sessionId;action='status'} | ConvertTo-Json -Compress | node "$bundle/cli.js"
```

- `request` 携带 `resources` 数组，元素如 `path:src` 或 `{"key":"path:docs","mode":"read"}`。只在 `active` 后操作。`waiting` 保留顺序，按原参数加 `id` 重试。`heartbeat`、`release` 带同一个 `id`。在 finally 释放，长期任务每五分钟续期。停止等待也用 `release`。疑似失活的租约需用户确认实际停止后通过 `remove-stale` 同时传 `id`、`confirm` 两个一致的值。
- 高冲突任务用 `task.open` 带 `taskId,summary,criteria`。后续动作都带 `taskId,revision`。`task.offer` 指定 `target`，执行者收到后用 `task.accept` 或 `task.reject`，原负责人可在接收前 `task.withdraw`。原负责人暂停对应范围。执行者另行取得租约，完成后 `task.deliver` 带 `evidence`，原负责人 `task.approve` 或 `task.return` 带 `review`。转交部分工作时给子任务独立 ID。
- 顶层会话通过 GavinMo1 的 `dsh-session-mailbox` 提供的 `list_sessions`、`send_session_message`、`read_session_reply` 协调。发送任务 ID、范围、修订号及验收摘要。投递回执只能证明投递状态，接收以任务记录为准。缺少邮箱时查 `status`。子 Agent 用宿主原生 `send_message`。避免自动回复回执或向无关会话发消息。
- 低冲突任务用 `tree.create`、`tree.inspect`、`tree.submit`、`tree.merge`、`tree.retire`。每项带 `taskId`。在返回的 `path` 独立执行。仅在获准时创建本地提交。提交成果可带 `integrator` 指定整合者，通知其检查差异和测试。明确授权合入后使用完整 `commit`。主树前进或存在未提交内容时保留成果并报告。详见 `docs/worktrees.md`。
- Unity 用 `unity.discover`、`unity.register`、`unity.select`、`unity.resources`。注册和选择带 `instanceId`，资源带 `paths`。选择自动申请租约，单独资源解析加 `acquire:true` 才申请。核对实例、项目路径和 `lease.status` 后才操作编辑器。详见 `docs/unity.md`。

## 收尾

使用 `request` 时，单轮资源传 `scope: turn`，重试、续期和释放均保留该字段。跨轮任务使用默认作用域，在实际结束时显式释放。`scaffold` 创建归属当前任务的临时目录。只有明确允许自动回收时，才在 `tree.create` 指定 `autoRetire: true`。

DSH 每轮结束自动核对本会话的登记项。`audit` 只读核对，`finish` 执行同一回收规则。检查 `retained`，对未完成的转交、工作树、本地文件和未释放的租约说明归属和原因。工作树只在已合入、允许回收且干净时自动移除，临时目录只回收身份未变、无人占用的空目录。用户文件、已初始化的项目模板及日志长期保留。进程异常终止后使用 `audit` 核对。

旧版 WorkingAgent 文本注册表与 MAW SQLite 各自独立。旧项目保留原租约要求，所有参与者切换到同一协议并核实无遗留占用后才采用 MAW 单独协调。Shell、外部编辑器和多次工具修改的范围需要显式租约。
