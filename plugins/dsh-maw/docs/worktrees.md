# 本地 Git 工作树与提交交付

## 维护规则

[工作树模块](../worktrees.js)的接口、路径判据、合入或清理条件变化时，同步维护本页和[临时仓库测试](../test/worktrees.test.js)。验证记录包含 Node.js 和 Git 版本、测试结果与拒绝场景。

## 目录

- [调用约定](#调用约定)
- [执行与交付](#执行与交付)
- [拒绝与恢复](#拒绝与恢复)
- [所有权与边界](#所有权与边界)
- [自动化测试](#自动化测试)

## 调用约定

Node.js 22+ 通过 ESM 调用 `await worktree(root, action, input)`。`root` 是本地主工作树的绝对路径，根目录下需有实际的 `.git` 目录。Git 命令使用本机 `git`。主工作树的父目录需允许创建同级目录。调度入口负责执行者授权、资源租约与运行目录选择。

所有操作都需要 `input.taskId`，长度为 1 至 256 个 UTF-16 代码单元，排除控制字符和首尾空白。任务 ID 在同一主工作树内唯一，清理后保留记录。

| `action` | 其他输入 | 操作与重放条件 |
| --- | --- | --- |
| `create` | 可选 `base`、`paths` | 从当前分支的完整 HEAD 建立独立的 detached HEAD 工作树。指定 `base` 时必须与 HEAD 完全相同。相同任务仅在 `active`、主树仍在基线且两树干净时复用。 |
| `inspect` | 无 | 返回当前两树状态和记录的成果。已清理任务的 `head` 为 `null`。 |
| `submit` | 可选 `commit` | 登记任务树的现有 HEAD，指定 `commit` 时要求完全匹配。成果一经登记即固定，重复交付只返回原成果。 |
| `merge` | 必填 `commit` | 只接受已登记的完整提交号。原分支在基线时执行快进。原分支已包含该提交时只登记合入状态。 |
| `retire` | 无 | 清理已合入且原分支仍包含成果的任务树，或停留在基线的 `active` 任务树。重放只读已清理记录。 |

成功结果可直接序列化为 JSON。`ok`、`action`、`taskId`、`status` 和 `replayed` 描述本次操作。`status` 取 `active`、`submitted`、`merged` 或 `retired`。`path` 是任务树绝对路径。`branch` 和 `base` 保存主树的原分支与基线。`head`、`dirty` 描述任务树，`mainBranch`、`mainHead`、`mainDirty` 描述主树。`commit` 和 `changedPaths` 保存交付提交与相对基线的净改动路径。拒绝时抛出带 `code` 的错误。

## 执行与交付

```js
import { worktree } from './worktrees.js'

const taskId = 'build-17'
const task = await worktree(root, 'create', { taskId, paths: ['src', 'test'] })
// 执行者在 task.path 工作、验证，并根据授权自行提交。
const delivery = await worktree(root, 'submit', { taskId })
```

`paths` 省略时结果为 `null`，允许全仓变更。指定时使用非空数组，条目为 `/` 分隔的仓库相对路径，按大小写精确匹配同名文件及目录子项。禁止绝对路径、点段、`.git`、反斜杠和通配符。创建后范围固定。交付要求基线之后有线性提交和非空净改动。范围检查覆盖每次提交、重命名两端和被后续提交撤销的改动。

审阅者可在主树用 `git log <base>..<commit>` 和 `git diff <base> <commit>` 核对历史和内容。确认后独立调用合入，使用审阅时保存的完整提交号。任务完成且执行进程退出工作树后再调用清理。

```js
await worktree(root, 'merge', { taskId, commit: reviewedCommit })
await worktree(root, 'retire', { taskId })
```

## 拒绝与恢复

- `MAIN_DIRTY` 和 `TASK_DIRTY` 表示存在本地改动或 Git 操作未结束。暂存、未暂存、未跟踪、跳过检查的索引条目及进行中的合并或变基均会阻止相关操作。任务树还检查忽略文件。请先检查并妥善保存本地内容。主树合入使用 `--no-overwrite-ignore` 保护同名忽略文件。
- `BASE_MOVED` 和 `BAD_BRANCH` 保留原任务树及交付。即使主树仅有互不相干的新提交，模块也不自动合并分叉历史。用户可在新主树 HEAD 上另建整合工作树，审阅、合并原提交并验证，再自行将已确认的整合结果快进到原分支。原提交成为原分支祖先后，重放带原提交号的 `merge` 即可登记。仅复制补丁或压缩提交不建立祖先关系，原工作树保持可用。
- `HEAD_CHANGED`、`OUT_OF_SCOPE`、`UNMERGED` 表示成果变化、超出范围或缺少可确认的合入。保留现场，通过 `inspect` 与 Git 历史核对。模块不代为创建提交、暂存、重置、变基、强删或推送。
- `BUSY` 表示仓库操作锁被占用。并发调用可稍后重试。进程中断时，先核实没有操作在运行，再检查 `.git/maw-worktrees/lock`、任务记录及 `git worktree list --porcelain`。登记与 Git 操作分别落盘，中断可能留下孤立目录或记录。模块拒绝自动接管陌生目录。合入已完成且原提交仍可达时可以重放 `merge`。

## 所有权与边界

模块按主树真实路径和任务 ID 计算 SHA-256，取前 32 个十六进制字符构造同级目录 `maw-<摘要>`。记录位于主树 `.git/maw-worktrees`，任务树的 Git 登记目录保存配对标记。创建要求目标和登记目录均不存在。操作前校验目录真实路径、Git 根目录、公共 Git 目录、反向指针、标记和 detached HEAD。清理使用 Git 的普通 `worktree remove`，不递归删除调用方指定的路径。

工作树隔离文件与索引，共享对象库、引用和仓库配置。`paths` 限制交付范围，不限制运行中进程的文件访问。仓库锁仅串行化本模块的调用。需要信任本地仓库、Git 配置、过滤器及执行者。操作时应避免其他进程同时改写这两棵树或 Git 元数据。

## 自动化测试

在仓库根目录运行 `node --test plugins/dsh-maw/test/worktrees.test.js`。测试在系统临时目录初始化实际 Git 仓库，创建独立提交并验证快进、重放、分叉拒绝、忽略文件保护、路径范围、登记目录重定向和清理。测试身份通过 Git 单次命令参数提供。
