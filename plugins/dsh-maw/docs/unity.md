# Unity 实例核验与资源绑定

## 维护规则

实例判据、路径规则或租约键变化时，同步维护本页与[自动化测试](../test/unity.test.js)。本机核验记录注明 Node 和 Unity 版本、实例状态与目录共享范围，避免记录完整进程命令行。

## 目录

- [本机只读查询](#本机只读查询)
- [实例核验](#实例核验)
- [路径与租约](#路径与租约)
- [可重现测试](#可重现测试)

## 本机只读查询

在仓库根目录用 PowerShell 7 和 Node.js 22+ 执行。将 `$root` 设为本机 Unity 项目的绝对路径。命令通过[只读模块](../unity.js)查询当前运行状态，保留编辑器和项目原状。

```powershell
$root = 'D:\Unity\Projects\My_3DProject'
node --input-type=module -e 'import {unity} from "./plugins/dsh-maw/unity.js"; console.log(JSON.stringify(await unity(process.argv[1], "discover"), null, 2))' $root
```

逐个查询主项目、ParrelSync 克隆和独立 worktree。比较 `project.directories` 中各目录的真实路径。`project.linked` 列出重定向的顶层目录。`cloneMarker` 只表示根目录存在 `.clone`。

核对返回的 `root`、`pid`、`startedAt` 和 `executable`，将目标实例的 `instanceId` 复制到 `$instanceId`。以下命令演示注册前核验和选择，示例资源路径可换成实际场景或 Prefab。

```powershell
$instanceId = '从 discover 复制的实例 ID'
node --input-type=module -e 'import {unity} from "./plugins/dsh-maw/unity.js"; const [root, instanceId] = process.argv.slice(1); for (const action of ["register", "select"]) { const r = await unity(root, action, {instanceId, paths:["Assets/Core.meta"]}); console.log(JSON.stringify(r, null, 2)); if (!r.ok) break }' $root $instanceId
```

编辑器关闭时，仍可离线解析路径。以下命令只读文件系统。

```powershell
node --input-type=module -e 'import {unity} from "./plugins/dsh-maw/unity.js"; console.log(JSON.stringify(await unity(process.argv[1], "resources", {paths:process.argv.slice(2)}), null, 2))' $root 'Assets/Core.meta' 'Packages/manifest.json'
```

## 实例核验

`await unity(root, action, input = {})` 返回 JSON 可序列化对象。`root` 指向具备 `Assets` 与 `ProjectSettings/ProjectVersion.txt` 的项目根。项目版本取自 `m_EditorVersion`。

| `action` | `input` | 成功结果 |
| --- | --- | --- |
| `discover` | `{}` | `project`、`status`、`instances`，以及空的 `resources` |
| `register` | `{instanceId, paths?}` | 复核通过的 `instance`、`project`、`bindings`、`resources`，供调用方登记 |
| `select` | `{instanceId, paths?}` | 用当前快照重新核对目标，返回字段与 `register` 相同 |
| `resources` | `{paths, instanceId?}` | 至少一条路径的 `bindings`、`project` 与 `resources`。传入实例 ID 时同时核验并返回 `instance` |

实例查询读取 `Library/EditorInstance.json`，再用 Windows 自带的 Windows PowerShell 和 CIM 查询本机 `Unity.exe`。查询限制为 10 秒。PID、编辑器路径、版本及进程的 `-projectPath` 必须与当前项目匹配。批处理和资源导入工作进程不参与选择。进程完整命令行只用于本地解析。实例 ID 包含项目根、PID、进程创建时间与编辑器路径的摘要，重启后需重新发现。

`discover` 的 `ok: true` 表示查询完成。只有 `VERIFIED` 返回可选实例。`NO_MARKER` 表示缺少实例文件，`STALE_MARKER` 表示对应 PID 不在 Unity 进程快照中，`EDITOR_MISMATCH` 表示证据不匹配。单独的 `Temp/UnityLockfile` 无法确认编辑器身份。查询以指定根目录的单个标记为范围，无法判断没有标记或启动参数缺失的编辑器是否运行，也不检测编译、播放或 MCP 状态。

失败返回 `{ok:false, code, message, resources:[]}`。缺少显式 ID 时返回 `INSTANCE_REQUIRED`，过期或跨项目 ID 返回 `INSTANCE_MISMATCH`。CIM 查询失败时返回 `QUERY_FAILED`，非 Windows 环境需要实时查询时返回 `UNSUPPORTED_PLATFORM`。实例核验仅代表查询时点。调用方负责保存注册记录，在操作前复核选择并向统一租约内核申请全部资源。

## 路径与租约

`paths` 接受项目相对路径或位于该项目下的绝对路径。只解析 `Assets`、`Packages` 和 `ProjectSettings` 下的目标。顶层目录分别调用 `realpath`，新建目标从最近存在的祖先解析。路径包含 `..`、内部链接越出对应真实目录或元数据异常时，整批申请失败。

- `path:<绝对路径>` 使用平台原生真实路径。`Assets` 下输入资源或其 `.meta` 均绑定这两条路径。`.unity` 对应 `scene`，`.prefab` 对应 `prefab`，其他资源对应 `asset`。`Packages` 与 `ProjectSettings` 只绑定指定路径。
- `unity:guid:<assetSpace>:<guid>` 绑定资源标识。读取 `.meta` 前 64 KiB 中唯一的顶层 `guid`，要求非全零的 32 位十六进制值，统一转小写。缺少 `.meta` 时返回 `guid: null` 并保留两个路径键。资源改名时应同时提交源和目标路径。
- `unity:instance:<instanceId>` 只在实例复核通过时返回。资源数组去重并排序。模块不写注册表、不加锁、不发编辑器指令。

`worktreeId` 根据项目真实根目录生成，`assetSpace` 根据真实 `Assets` 目录生成。两者使用 SHA-256 的前 24 个十六进制字符，Windows 路径以小写参与摘要。共享 `Assets` 的克隆使用相同 GUID 键，各实例仍按根目录区分。独立 worktree 即使保留相同 GUID，也有自己的资源范围。目录名称、Git 分支和 `.clone` 标记均不决定共享关系。

## 可重现测试

```powershell
node --test plugins/dsh-maw/test/unity.test.js
```

测试在系统临时目录生成 Unity 项目、独立工作树布局和克隆。Windows 使用真实目录 junction，其他平台使用目录符号链接。测试通过代码注入模拟进程快照，覆盖资源与元数据绑定、同 GUID 的跨路径冲突、实例重启、错误项目、残留标记和路径越界。测试结束清理自身临时目录。真实 CIM 查询使用上方本机命令单独核验。
