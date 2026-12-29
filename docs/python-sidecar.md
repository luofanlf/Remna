# Python 本地后端与桌面通信

**方案 B 的 v2 正在隔离目录内演练。** M7 仍运行本文末尾记录的 v1。M8 把按需启动的单段 Agent 升级为随应用启动的完整后端。界面继续经 preload 的类型化方法操作，Python 负责业务、存储、模型与工具。详见[架构与数据交接](architecture.md)、[任务契约](agent.md)和[实施步骤](learning-agent.md)。

## 目标 v2 · 通信和启动

保留父子进程私有标准流，使用 JSON-RPC 2.0。应用协议版本 v2 与 JSON-RPC 格式版本、数据库版本和备份版本分别协商或校验。首版不开本地端口，不引入 HTTP 服务框架。内置工具是 Python 函数，MCP 留给将来的外部工具集成。

1. **启动**　Electron 在可信路径启动打包后端，用独立实例编号绑定读写管道和数据目录。先显示初始化状态。后端只加载离线学习必需组件，模型服务延迟初始化。使用受信参数选取用户目录，渲染层无权切换根目录或可执行文件。
2. **握手**　`initialize` 返回应用协议版本、实例、支持的方法、帧上限及启动状态。先核验协议和必要能力，再按[切换步骤](architecture.md)打开库。只有 `ready` 后接受业务命令，迁移中单独报告阶段。版本不符就停止并指向匹配的安装包，禁止自动退回 v1。握手、迁移与模型请求分别设置超时，迁移期间不得因旧版单卡超时而强杀进程。
3. **传输**　UTF-8，每行一个 JSON 对象，换行转义，每帧最多 4 MiB，不含分隔符。按字节缓冲再解码，超限、非法帧、方向错误和未知方法拒绝。标准输出专用于协议，标准错误仅允许脱敏诊断。沿用进程与请求配对，v2 显式允许白名单事件通知，旧解析器不得直接接收新帧。
4. **并发**　控制消息、任务调度与耗时 I/O 分开。模型等待、PDF 解析、语音上传不能堵塞队列读取、取消和普通学习。对同一写操作串行校验，网络等待期间不持有写事务。大批任务限制并发与队列长度，消费者慢时合并可替代进度，禁止丢终态或授权请求。

### 已实现的隔离入口

`startBackend` 由主进程以 `--backend-v2 --data-dir <绝对目录>` 拉起同一个 Python 子进程程序。只锁定并使用该目录内的 `migration-v2`。握手传 `{"version":2}`，之后请求带本次 `instanceId`，可用方法以握手清单为准。下文的建议接口还包含后续阶段。

8C 握手校验版本后打开隔离库。`storage.snapshot` 校验独立 SQLite 副本，旧库升级前自动保留对应版本副本。`backup.export` 和 `backup.restore` 仅使用隔离区内 `library.remna`，恢复要求 `confirm=true`，提交前写入 `recovery.remna`。正式库交接与授权文件选择留待 8I–8J。

8D 已开放 `library.list`、`deck.create/rename/delete`、`card.create/edit/delete/answer`、`review.queue`、`practice.queue`。非空分类通过 `deck.delete` 的 `moveTo` 事务迁移，编辑与读取背面须带 `id` 和 `revision`。列表及正式队列支持分类筛选和 `offset/limit`，返回后端时间、计数及下一到期时间。

8E `review.preview` 返回冻结时间、背面和四档候选。`review.confirm` 接受 `attempt`、`grade` 和可选 `result`，`practice.record` 还需要卡片引用。重复确认返回 `replayed`，相同尝试的冲突内容被拒绝。恢复后未提交的预览作废。

8F `document.import` 接收 `title` 与 `text`，或 `title`、`format`、`token`。文件仅从隔离目录的 `<UUID>.upload` 读取一次，拒绝链接，限 50,000,000 字节。PDF 首次导入或提供的 `expectedId` 不匹配时返回 `requiresConfirmation=true`、候选 ID 和样段，不写入。核对后重新提供文件及确认的 `expectedId`。相同 ID 复用历史分段和进度。`document.list/get`、`draft.list` 分页读取，`card.citation` 按卡片取引文。分段保存仅供 Python 内部调用，`draft.accept` 接收 `documentId` 与用户审核的 `cards`。

8G `settings.read/save/probe` 使用 `text` 或 `speech` 配置，探测仅用于文本。私有 fd 3 使用独立双向管道，逐行 JSON 限 64 KiB，按 `instanceId`、请求 ID、用途、服务地址与版本核对。新密钥引用单次有效 15 秒。`speech.begin` 声明 UUID 与原始总字节数，`speech.chunk` 从 0 连续编号，每块最多 512 KiB 原始音频，`speech.transcribe` 只消费完整录音。120 秒未提交则清理。`operation.cancel` 按请求 ID 取消探测、上传或转写。资料文件由主进程写入受限中转文件，解析在工作线程进行。

8H `task.start` 受理 `answer.grade` 或 `cards.generate`，同类替换、异类并行。`task.event` 的 `seq` 从 1 开始。桌面忽略重复通知，发现跳号或收到终态时查询 `task.status`。批改反馈仅随完成状态回传。保留当前实例最近 64 个终态，重启即清空。`task.cancel` 撤销提交资格后中断执行。恢复备份会清掉旧反馈，保留本次取消的回执。Steering 在 8K 开放。

8I 桌面演练使用显式临时目录。断线只允许一次重启，通过 `study.receipt` 和 `draft.receipt` 对账，原写入不会自动重发。超帧草稿选择沿用一次性中转。

### 建议接口

| 方向 | 方法示例 | 输入与约束 |
| --- | --- | --- |
| 桌面 → 后端 | `initialize`、`health`、`shutdown` | 协商、健康与关闭。未就绪只允许生命周期与受限恢复操作 |
| 桌面 → 后端 | `library.list`、`deck.move`、`card.edit`、`card.answer` | 分页摘要、分类与卡片操作，按版本返回背面。列表不泄漏背面 |
| 桌面 → 后端 | `review.queue`、`review.preview`、`review.confirm`、`practice.record` | 后端决定时间和候选。确认只接受有效尝试、选择与可选反馈 |
| 桌面 → 后端 | `document.import`、`draft.list`、`draft.accept`、`backup.export`、`backup.restore` | 受限文件引用或粘贴数据、编辑选择和明确确认。恢复另需覆盖确认 |
| 桌面 → 后端 | `settings.read`、`settings.save`、`settings.probe`、`speech.transcribe` | 地址、模型、凭据引用、录音传输编号。只返回配置状态或可编辑转写 |
| 桌面 → 后端 | `task.start`、`task.status`、`task.cancel`、`task.steer` | 传任务种类、目标与用户意图。立即返回受理结果，工作进度与终态异步通知 |
| 后续按阶段开放 | `source.bind`、`interview.answer`、`interview.pause`、`task.followUp` | M9–M13 新能力逐项协商，用户答题、运行时引导和追加工作分开 |
| 后端 → 桌面 | `backend.state`、`task.event` | 带实例编号，任务事件另有任务编号、单调序号、阶段和脱敏计数。结果按引用读取，禁止发送内部推理 |
| 后端 → 原生适配器 | 限定的凭据和文件授权请求 | 由主进程匹配用户已确认的服务或本地目标，不提供通用网络、工具执行或任意文件操作 |

以上为接口族示例。8D 覆盖所有现有分类、卡片增删改查和分类迁移，保留 [preload](../apps/desktop/src/preload/index.ts) 和 [主帧校验](../apps/desktop/src/main/library-ipc.ts) 的防护。桌面不接受渲染层透传任意方法名。输入必须有严格的判别字段、大小和归属校验，业务校验由后端最终执行。

### 一次整份制卡

以下编号仅示意，真实调用使用 UUID 任务编号和 64 位十六进制资料 ID。请求的 RPC 回执表示已受理。进度在对应段事务提交后发布，UI 通过草稿接口刷新。每个已受理任务只有一个逻辑终态，已有 UI 可由薄适配层转换为原来的回调和 Promise。

```json
{"jsonrpc":"2.0","id":"r1","method":"task.start","params":{"taskId":"t1","kind":"cards.generate","documentId":"doc1","preferred":"","instruction":"只问 RDB"}}
```

```json
{"jsonrpc":"2.0","id":"r1","result":{"instanceId":"b1","taskId":"t1","accepted":true}}
```

```json
{"jsonrpc":"2.0","method":"task.event","params":{"instanceId":"b1","taskId":"t1","kind":"cards.generate","seq":2,"type":"progress","completed":1,"total":2}}
```

- RPC `id` 配对应答，`instanceId` 隔离重启前后的消息，`taskId` 标识一次生成或批改，`callId` 仅用于后端内部的段或模型运行。用户确认写入用稳定的尝试或操作 ID。重复事件按序号忽略，序号缺口查询状态，旧实例事件直接丢弃。
- `task.start` 只允许白名单业务种类。M8 用 `cards.generate`、`answer.grade`，后续面试按能力扩展。普通请求一问一答，非终态事件不能当作写入成功。错误区分参数或版本、授权、忙、状态冲突、服务失败、取消和内部错误。仅固定错误码、可操作提示与短期追踪编号返回界面。
- `task.cancel` 先使任务失去提交资格，再中止 I/O 并清队列。与事务竞争时以提交事实为准。超时或断线时不得推测用户写入已经失败。重连先核对尝试 ID、草稿接受关系和已完成段。没有幂等依据的操作先刷新再由用户决定。禁止静默补发计费请求。

### 凭据与大载荷

- **凭据**　保留 Electron 的 safeStorage 原生适配，旧文件按服务种类和已核实的规范化地址读取，禁止把原密钥自动转给新地址。Python 管理配置语义与服务请求，按已确认的服务、地址、用途及配置版本取得短期凭据。8G 使用单独的私有父子进程通道交付给后端 HTTP 适配器，普通业务消息仅携带不透明引用。禁止在命令行、环境、普通 RPC、日志、模型上下文或持久化任务中传明文。新密钥经受限设置入口写入原生存储，读取设置只给 `hasKey`。取消、换地址、过期、重启均作废，失败允许重新录入或离线使用。
- **文件**　桌面对话框产生目的、范围、时效和实例绑定的授权。受信适配层交接特定文件或限定目录，后端执行具体解析与备份，禁止从模型或渲染层接受自由路径。备份包经授权文件通道处理，禁止塞进一条帧。仅 Python 存储层使用固定应用目录中的 SQLite 路径。
- **音频和大文本**　保留录音 20,000,000 字节、资料文件 50,000,000 字节上限。需要经过标准流时用有界分块，校验编号、顺序、原始总长和完成状态，按编码后的帧字节限流。中断或取消即清掉缓冲和临时文件，不提交残缺内容。列表、原文和草稿同样分页，避免把整个卡库塞进单帧。

### 失联、退出与验证

后台异常退出时，客户端停用写入并保留尚在窗口里的编辑，标记活动请求结果待核对。确认旧实例已结束后允许一次受控重启，重新握手并从持久化记录刷新。未提交预览、授权和队列作废，重新选择才继续。反复失败显示重试和数据恢复入口，禁止后台无限重启、覆盖数据库或启动旧业务引擎。正常退出先停止接收工作、撤权、收尾事务、关闭数据库、确认退出。管道关闭时后端自行收尾。超时仅清理自己启动的进程，重新打开时先检查一致性。

8B 用独立进程验证分帧和握手。8I 在安装副本验证系统凭据、签名、录音与文件授权、应用退出、突发中断和重启。8J 移除旧的反向模型和工具 RPC、单段入口、旧启动器及仅供旧链路使用的打包配置。完整验收见[开发版第 9 节](learning-agent.md)。

---

## M7 现状 · v1 迁移基线

以下内容仅用于当前实现的维护与等价性核对，随 8J 完成交接后归档。

### Sidecar 在 Remna 里做什么

Sidecar 是 Electron 在本机启动和管理的辅助进程。首次制卡或批改时，Electron 启动一个 `remna-agent`，后续任务复用，退出应用时一并结束。只浏览卡片或使用自评模式复习、加练时无需启动 Python。安装包携带解释器和依赖，用户无需另装 Python。

以一份两段的 Redis 笔记为例。Electron 从资料库取出第一段，交给 Python 组织提示词和工具循环。模型想查询已有问题时，Python 向 Electron 请求执行 `search_cards`。Electron 校验权限，返回有限的题目摘要。Python 交回候选卡片，Electron 核对引文、保存草稿并推进分段进度。第二段中途退出时，第一段仍可用。重新打开后由用户继续生成。

主动发起模型网络请求的仍是 Electron。选择云端模型时，当前任务需要的文字仍会发送给用户配置的服务。独立进程提供故障隔离，操作系统层面的文件与网络沙箱需另行设计。

### 进程边界

```text
React → preload → Electron 主进程
                    ├─ 任务管理、分段、校验、草稿、正式入库与 FSRS
                    ├─ 模型配置、凭据、HTTP 请求和授权工具
                    └─ 标准输入与输出管道 ⇄ Python 子进程
                                             └─ 提示词、批改、制卡循环
```

| 模块 | 职责 |
| --- | --- |
| [桌面任务协议](../apps/desktop/src/shared/tasks.ts) | 界面通过 `runTask` 和 `cancelTask` 发起或取消 `cards.generate` 和 `answer.grade` |
| [任务管理器](../apps/desktop/src/main/agent-tasks.ts) | 控制整个文档的进度和终态，保存前校验引用，批改前后复核卡片版本 |
| [主进程客户端](../apps/desktop/src/main/sidecar/client.ts) | 校验反向请求与调用顺序，核对原始工具参数和上下文，限制模型调用预算 |
| [标准流传输](../apps/desktop/src/main/sidecar/transport.ts) | 解析绝对路径，按需启动、握手、分帧、配对、取消和关闭 |
| [工具](../apps/desktop/src/main/agent-tools.ts)与[模型适配器](../apps/desktop/src/main/provider.ts) | Electron 根据活动调用授权，执行只读查询并代发模型请求。语音录制与转写沿用原路径，只有用户确认后的文字进入批改 |

### 通信约定

- **传输**　JSON-RPC 2.0 over stdio。标准输入和标准输出使用 UTF-8，每行一个 JSON 对象，正文换行由 JSON 转义。按字节流缓冲至完整行，单条消息上限为 4 MiB，不含换行符。标准错误仅写脱敏诊断，不输出正文、回答、提示词或密钥。
- **标识**　握手协商 Remna 协议版本 1。桌面 `taskId` 关联整次操作，单段或单卡另有唯一 `callId`，每个双向 RPC 请求用独立 `id` 配对。反向请求的 params 带 taskId 和 callId。model.complete 只另传 messages，tool.call 只另传模型返回的工具调用 id。工具结果是宿主序列化的 JSON 字符串。宿主校验进程实例、任务与调用的绑定，忽略旧进程或旧段的迟到回复。
- **权限**　只传当前段和要求或当前正反面及回答。凭据、文件路径、全量卡库、数据库连接和录音不进入管道。反向请求只允许使用当前调用绑定的模型和工具，拒绝自定义地址、请求头、任意网络访问和写库指令。
- **失败**　Python 启动失败、版本不兼容、超时或进程退出时，当前任务报错，不自动重放可能已计费的请求。保留已提交的段落，用户重试时分配新任务 ID。

| 方向 | 方法 | 用途 |
| --- | --- | --- |
| Electron → Python | `initialize`、`shutdown` | 协商版本与能力，正常退出 |
| Electron → Python | `section.generate`、`answer.grade` | 每次处理一个片段或一张卡片 |
| Python → Electron | `model.complete`、`tool.call` | 请求宿主调用模型或执行已授权的只读工具 |
| Electron → Python | `task.cancel` | 按任务与活动调用 ID 取消，使用无需回复的通知 |

### 启动与故障处理

开发模式使用 `/usr/bin/python3`，可用 `REMNA_PYTHON` 指定 Python 3.9+ 解释器绝对路径。打包应用只启动 `Contents/Resources/remna-agent/remna-agent`。构建命令见 [README](../README.md)。

并发首次调用共享一次握手。版本与能力确认后才发送任务内容。握手限时 5 秒，单卡 55 秒，单段 285 秒。用户取消时宿主先撤销该调用的访问权限并中断模型请求，再向 Python 发送取消通知。其他任务可继续运行。

进程异常退出或调用超时时，宿主清理该进程的全部待处理请求。下次用户发起操作时重新启动进程。制卡从首个未提交片段继续，批改失败保留回答并允许直接自评。退出应用时发送关闭请求并关闭管道，超时后仅终止本应用启动的子进程。
