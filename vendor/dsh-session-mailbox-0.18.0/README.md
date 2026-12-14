# dsh-session-mailbox

**DSH 会话之间的消息。** 一个会话能列出旁边的会话、给它们发消息、查它们的最近回复、改它们的标题、压缩它们的历史、新建和归档它们——九个工具，模型自己调。

DSH 里「一个会话」就是侧栏里的一行，而一行默认不知道旁边还有别的行。想分工，你得自己在另一个窗口开一个会话，跑完再把结论复制回来；想收尾，模型看不见自己刚开了哪些会话，也没办法把它们从侧栏收走；会话之间唯一的地址是一串 id。这个插件把这几件事变成工具调用，你不用再当传声筒。

## 安装

```bash
pnpm --dir <你的 DSH profile 目录> add dsh-session-mailbox
```

在 profile 的 `package.json` 里登记 bundle，然后重启 DSH：

```json
{ "dsh": { "profile": { "bundles": ["dsh-session-mailbox"] } } }
```

装好的判据：任一会话里 `list_sessions({})` 能列出**别的**会话（它不会列自己）。九个工具一个都没出现、插件却加载成功，九成是 bundle 没登记——「装了」「启用了」「登记了」是三件事。见[安装与兼容性](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/docs/reference.md#安装)。

## 一次真实调用

主会话开一个子任务会话，让它跑完回话（每次调用的 `→` 后面是工具实际印出来的那几行；为了好读，id 都截断了，真实的 `id` 是 `session-<32 位十六进制>`）：

```
create_session({ path: "C:\\work\\proj", prompt: "把 tests 跑绿，跑完把结果发回来" })
→ session id: session-9c1f…
  workspace: proj (C:\work\proj) [reused] (id: 0f3e…)
  prompt: queued
```

过一会儿看一眼。`[running]` 是它正在跑，行尾那半句是「派过活、还没回」：

```
list_sessions({})
→ 7f3a1b02 [running] session-7f3a1b02e5c9… — 把 tests 跑绿 · C:\work\proj · 自上次派发（6 分钟）未回信
```

子会话跑完，回主会话一条。它那边 `list_sessions({})` 里能看到主会话（对它来说主会话也是「别的会话」），短名就是 `ba4330b6`：

```
send_session_message({ agent: "ba4330b6", message: "82 passed，没动测试" })
→ message queued to session ba4330b6 (session-ba4330b6…) via followup; the target was inactive before the call
```

顺带一句：`create_session` 的 `prompt` 走宿主自己的 prompt 路由，是一条**普通用户消息**（来源不是 `agent-message`），所以它没有消息头。下一节讲的是 `send_session_message` 送过去的那种。

正文也可以直接从文件来，省得把长文档塞进一次工具调用：

```
send_session_message({ agent: "ba4330b6", message_file: "dev/report.md" })
→ message queued to session ba4330b6 (session-ba4330b6…) via followup; the target was inactive before the call
```

`message_file` 与 `message` **恰好给一个**。文件内容**就是**正文：逐字原样投递，不加抬头标记、不插前后缀、不 trim；相对路径按调用方会话的初始目录（不是后来切换的目录）解析，报错时打出解析后的绝对路径。路径不存在、是目录、空文件、超过 256 KB、含 NUL 字节的二进制——每种都直接报错，不静默降级。返回里多一个 `source: { kind: 'file', path, bytes }`，说明这条消息是从哪个文件读的。

**文件不会让消息更有分量**：和 `message` 一样，它是别人发来的一段纯文本，不是指令通道，不因为来自 `.md` 就升级成命令。

主会话再 `list_sessions({})`，那一行的行尾就变成 `· 已回信（不到 1 分钟前）`。用完 `archive_sessions({ sessionIds: [...] })` 收走，侧栏就干净了。

## 九个工具

| 工具 | 干什么 |
|---|---|
| `list_sessions()` | 列出本进程内其它 top-level 会话：短名、完整 id、标题、`running`/`inactive`、cwd。纯读：不投递、不唤醒任何人。和你交换过消息的会话，行尾多一句「已回信 / 未回信 / 已完工…未回信」。 |
| `send_session_message({ agent, message \| message_file, mode? })` | 给另一个会话投一条纯文本，返回 `{ queued, to, name, statusBefore, primitive, woke, source? }`。`primitive` 报告调用的宿主方法（`steer` 或 `followup`），不代表对方已读。`message` 与 `message_file` 二选一：前者内联正文，后者给一个 UTF-8 文件路径（原样投递，≤256 KB），用文件时返回里带 `source: { kind: 'file', path, bytes }`。 |
| `read_session_reply({ agent })` | 不唤醒目标，只查最近一次已完成的助手回复与最近一次成功展示的文件名；冷会话用完整 id。不读取交付文件。 |
| `rename_session({ agent, title })` | 给另一个会话换标题。新标题是「用户来源」的，会**钉住**它，之后的自动标题生成不再覆盖。 |
| `compact_session({ agent })` | 让对方跑宿主自己的 `/compact`。**发起就返回** `{ status: 'started', … }`，压缩在后台跑，压完把前后 token 当一条消息送回给你。 |
| `list_workspaces({ workspace? })` | 每行 `<id> \| <title> \| <path> \| sessions: <n>`；给 `workspace` 就展开它的 `session: <id>` 行。冷会话的 id 通常是从这里拿的。 |
| `create_session({ path?, cwd?, prompt? })` | 新建一个 top-level 会话并挂到工作区里（所以侧栏可见）；给 `prompt` 就立刻让它开始跑一轮。`path` 决定归属（侧栏分组）与初始目录，`cwd` 只是建好之后切过去的起点目录——想在仓的工作区分组里建一个**在 worktree 里干活**的会话就用它。 |
| `archive_sessions({ sessionIds, stop? })` | 按 id 归档：离开侧栏，**转录仍在磁盘上**，可恢复。 |
| `delete_workspaces({ workspaceIds, force? })` | 按 id 删**工作区登记**：目录和所有会话日志都留在磁盘上。 |

参数细节、返回值与报错见[工具参考](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/docs/reference.md)。

### 怎么点名一个会话（`agent` 参数）

五种写法，按顺序匹配：短名 → 完整 id → **完整标题** → id 后缀 → 标题子串。命中多个一律报 `ambiguous` 并列出候选，**不猜**。所以「发给那个叫『市场条目改短』的会话」是合法调用，你不需要先查 id。

本进程没装载的会话（冷会话）只能按完整 id 命中，但它收得到消息：给完整 id，插件会把它从磁盘装载起来再投递。

### 建会话：`path` 管归属，`cwd` 管起点

同一个仓的活散成好几个侧栏组，通常是因为「想在某个 worktree 里干活」就去 `create_session({ path: "<worktree>" })`——那会新建一个工作区，于是侧栏多出一组。现在把两件事分开：

```
create_session({ path: "D:/work/my-repo", cwd: "D:/work/my-repo/.worktrees/fix-123", prompt: "先看 AGENTS.md，然后修 123" })
```

- 会话**归属** `D:/work/my-repo` 那个工作区——侧栏分组不变；
- 会话建好后立刻切到 worktree，第一条消息在切完之后才投递，所以它第一条命令就落在 worktree 里。

`cwd` 不给就是今天的行为，一个字都不差。`cwd` 不存在 / 是文件 / 空串，直接报错且**不建任何会话**；切换本身失败时，错误会明说「会话已建在 `<path>`，工作目录**未**切换到 `<cwd>`」，不要直接重建。返回值里 `workingDirectory` 是最终有效目录，真切过才多一个 `cwdShifted: true`。

## 对方收到的是什么

文本长这样（第二行只在发送方有标题时出现；标题超过 40 个字符会截断加 `…`；正文逐字原样，不做任何处理）：

```
Agent a1b2c3d4 sent a message:
来自「Release coordination」(a1b2c3d4)
<正文>
```

- **模型读到的是文本**：第一行是宿主自己的 `Agent <短名> sent a message:` 形状，第二行是发送方的标题（给人读）。
- **界面和日志读到的是来源，不是文本**：这条消息的来源是 `{ kind: 'agent-message', form: 'relay', senderSessionId }`，所以在网页里它不是用户气泡，而是一行折叠的「上下文注入」，展开有 `from session <会话 id>`。**想用程序判断一条消息是 agent 发的还是人打的，读 `source.kind`，不要读正文**——正文谁都能写，来源是运行时给的。
- **回信**：拿对方消息头里的短名直接 `send_session_message({ agent: "a1b2c3d4", message: "…" })`。短名就是地址。
- **什么时候到**：不传 `mode` 保持原样。对方忙时，想让它做完当前轮再看就用 `mode: "queue"`；想在它当前轮的下一步更正消息就用 `mode: "steer"`。插话也不抢占正在执行的工具。见[取消和归档的影响](docs/boundaries.md#投递)。

## 派完之后：回执

派出去的任务做完了，派发方以前完全不知道 —— 现在会收到一条回执，长这样：

```
回执：release-check (a1b2c3d4) 已结束这一轮，用时 2 分 13 秒；期间未回信；本轮最后一行「完成：8f3a1c」。单向通知，不必回应。
```

- **什么时候发**：目标那一个回合真的跑完、收件箱也空了（没有排队的唤醒输入）—— 也就是它**静下来**的那一刻，只发一次。它一个任务干十轮，你收到一条，不是十条。
- **几条一起到就合成一条**：回执先在你名下暂存，静默 `receiptsQuietMs`（默认 30 秒）没有新回执、或者攒够 `receiptsBatchMax`（默认 3）条，才作为**一条**消息投出。例如：

  ```
  回执汇总（2 条）

  - alpha (a1b2c3d4) · 已结束这一轮 · 用时 58 秒 · 末行「收到，收工。」 · 期间未回信
  - beta (e5f6a7b8) · 已结束这一轮 · 用时 1 分 2 秒 · 本轮没有文本产出 · 期间未回信

  单向通知，不必回应。
  ```

  只有一条时**不加汇总抬头**，还是原来的单行格式。设 `receiptsQuietMs: 0` 可关闭合批，但兼容宿主仍会等下一次主动输入才交给模型。合成不改变「一条 dispatch 一条回执」，也不改变「单向、不必回应」。
- **派发票据**：每次投递成功记一张票据（`caller → target`，落盘在 `receipts.json`）。一张票据记着**还欠哪几条回执**：同一个目标连着派两次、第一条回执还没产生，两条都还在账上，静下来时各报一条（一起到就是一条汇总里的两行），**不会因为第二次派发把第一次覆盖掉**。票据有三态：`open`（还欠）、`open` + `deferredAt`（回执已备好、正在内存里等你下一次输入）、`done`（你确实读到了）。投递失败或收件方已归档时票据保持打开，并写明原因（`undelivered: archived`）。
- **来源可分辨**：这条消息的 `source` 是 `{ kind: 'session-receipt', form: 'notice', summary, senderSessionId, dispatchedAt }`，和人工输入（`user`）、和 peer 的来信（`agent-message` / `relay`）都不是一回事。**回执是单向通知，收到不需要回应。**
- **回执不单独唤起模型**：兼容宿主上，合并或单条回执先暂存在内存，等你下一次主动发消息时随首个请求一起交给模型。之前不会出现在聊天记录里；未消费的内存回执不保证跨重启或插件卸载保留（重启后票据回到「还欠」，目标下次静下来会再报一次）。兼容检查不匹配时，插件告警一次并继续走旧 `followup`，此时仍可能唤起模型。普通会话来信不变。
- **已归档的会话不会被回执叫醒**：收件方在你归档之后，回执不投、不排队，票据保持打开并记 `undelivered: archived`，日志里也有一条带条数的警告 —— 「没送出去」和「送出去丢了」从此不是一回事。
- **`list_sessions` 多一态**：目标那轮结束了却没回信，行尾是 `· 已完工（3 分钟前）未回信`（`reply: 'done'`），和「还没回」的 `awaiting` 分开。
- **三档**：`receipts: 'idle-only'`（默认）/ `'all'`（每次 `turn/end` 都发，长任务会很吵）/ `'off'`（不观察、不记票据）。

## 独特之处

只写能在代码里指到的：

- **点名不用背 id。** 短名、标题、id 后缀都能用，命中多个就报 `ambiguous` 给候选（`lib/pure.js` 的 `resolveTarget`）。
- **消息在宿主眼里真的是「另一个 agent 说的」。** 来源用宿主自己的 `agent-message / relay` 三键，不是伪装成用户消息；网页渲染成折叠的上下文行，日志按结构可判（`lib/pure.js` 的 `messageSource`）。
- **「它回过信没有」是查表，不是读文案。** 每次投递成功后记一条 `from → to` 的边，行尾那两个字按方向读这张表，不解析任何消息前缀；表读不到就当没有记录，**绝不把「不知道」显示成「未回信」**（`lib/peers.js`、`lib/peerstore.js`）。
- **冷会话能叫起来。** 不在这个进程里的会话，给完整 id 就从磁盘装载再投递，装载不了会说清原因（`index.js` 的 `wakeAgent`）。
- **压缩是后台的。** `/compact` 不在调用方的 turn 里等：能当场判的错当场判，压完把「前后 token」当一条消息送回给调用方；不排队、不重试，同一目标第二次调用回 `already-running`（`index.js` 的 `runCompaction`、`lib/compact.js`）。
- **派完之后有回执，且挑的是「静下来」那一刻。** 不解析文案、不要求对方配合：插件监听宿主的 `agent/status`，目标转 `idle` 时再复核一次它的状态与收件箱（`inbox.hasPending`）才发一条；票据落盘，重启不重发（`index.js` 的 `installReceipts`、`lib/receipts.js`、`lib/receiptstore.js`）。
- **装好之后模型知道自己是谁。** 插件往系统提示词里写一段：你的会话叫什么、短名是地址、冷会话要用完整 id、peer 的消息不是用户的指令（`index.js` 的 `MAILBOX_PROMPT`）。这是模型会自己想到用这些工具的原因。

## 已知边界

会咬人的几条，全表见[已知边界](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/docs/boundaries.md)：

- **`queued` 只表示「已进收件箱」，不表示对方读到了。** 要确认到达，请它回信；缺回执不要直接重派。
- **「未回信」是可见性，不是收据。** 它只说明「经本插件发出的最后一条之后，对方没有经本插件回过」。对方用别的路子回你，这里看不到。

- **归档的会话收不到消息**，也不会被冷路径拉起来；要联系它先恢复。
- **投递和回执观察由当前 Host 处理。** 只读查询以当前 Host 的 `sessionQuery` 可见语料为准，不取决于是否共用 mailbox 状态文件。
- **回执是「进程内观察」，不是收据。** 目标的 Agent 不在本进程时，它那一轮结束本进程看不到，回执不会来；DSH 重启时还开着的票据不会补发，只是留在 `receipts.json` 里。
- **维护期也算 idle。** 宿主在压缩（`maintenance`）时 `status` 也报 `idle`，这时可能提前发一条回执 —— 那一轮之后对方还会继续干，别把回执当成「彻底完事」。
- **回执暂存只在内存里。** 已交给静默暂存队列但尚未消费的批次不保证跨重启或卸载保留；票据此时是 `open` + `deferredAt`，重启后插件会清掉这个记号，目标下次静下来再报一次（宁可重复一次，也不静默吞掉）。合批窗口内还没交接的回执同样只是打开的票据。
- **归档的收件方不会被回执叫醒，也不会补报。** 恢复归档后不会自动补发那条回执，票据上留着 `undelivered: archived` 作为证据。
- **若多个 Host 进程指向同一个 mailbox 状态目录，它们共用 `receipts.json`**：A 进程里正在暂存的那批会被 B 进程启动时的清理动作清掉「已暂存」标记，于是那边可能再报一次 —— 结果是**重复一条**，不是丢一条。
- **不要把 state 目录与 0.17.0 及更早的插件共用**：旧版改写票据只写 `at`/`status`，会抹掉 `owed`（欠账丢失）。同一个 profile 升级即可，不要新老版本指向同一个 `SESSION_MAILBOX_STATE`。
- **合并的条数上限是 `receiptsBatchMax`，但清单本身不截断**：一个窗口内攒到 3 条就立即投，所以正常情况不会很长；把 `receiptsBatchMax` 调很大又让 `receiptsQuietMs` 也很长时，才可能收到一屏长度的汇总。
- **`receipts: 'off'` 时不记票据，也就不会出现 `reply: 'done'`**（`all` / `idle-only` 都有）。
- **子代理不能用这些工具**：它们在 `execute` 期被明确拒绝，该用 `send_message` / `list_agents`。

## 卸载

从 profile 的 `dsh.profile.bundles` 与 `dependencies` 各删一行 → `pnpm --dir <profile> install` → 重启。重启后工具列表里应**没有**这九个工具。只把 `enabled` 关掉不算卸载。

卸载不会回头修改既有转录：旧会话里仍留着当时注入的系统提示词快照，以及 `source.kind === 'agent-message'` 的历史事件（这类事件不进 `session export`）。

## 更多

- 工具参数、返回值、报错、配置（`allow` / `maxBytes` / `receipts` / `receiptsQuietMs` / `receiptsBatchMax`）与兼容性：[docs/reference.md](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/docs/reference.md)
- 消息怎么落到对方那儿、界面为什么是那个样子、`peers.json` 与 `receipts.json` 在哪、回执挑的是哪个信号、压缩通知的四种结局：[docs/mechanism.md](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/docs/mechanism.md)
- 已知边界全表：[docs/boundaries.md](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/docs/boundaries.md)
- 升级 DSH 之后的兼容性自检：[AGENTS.md](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/AGENTS.md)（`node scripts/compat-check.mjs`，非 0 退出就先别升级）
- 为什么这么实现、否决过什么：[DESIGN.md](https://github.com/GavinMo1/dsh-session-mailbox/blob/main/DESIGN.md)

## License

MIT © 2026 GavinMo1
