# Python 本地后端与桌面通信

[Electron 入口](../apps/desktop/src/main/index.ts) 用 [startBackend](../apps/desktop/src/main/sidecar/backend.ts) 启动一个 [Python 子进程](../apps/agent/agent.py)。它随桌面应用退出，离线学习也使用该进程。没有常驻服务、本机监听端口或第二套运行时。模型工具在 Python 内调用。见[系统架构](architecture.md)和[任务契约](agent.md)。

## 启动与协议

1. Electron 选定资料库后申请单实例锁。开发版使用隔离解释器，安装版从 `Contents/Resources/remna-agent/remna-agent` 启动。参数为 `--backend-v2 --data-dir <userData绝对路径> --credentials-fd 3`。仅离线协议测试可省略凭据通道。Remna Preview 会在这些参数前加 `--preview`，只允许开发态使用独立的 `Remna Preview` 目录，首次建库时填入示例。安装版拒绝该参数。
2. Python 独占用户目录。[服务入口](../apps/agent/backend/server.py) 收到 `initialize` 和 `{"version":2}` 后执行[数据交接与核验](architecture.md)。成功返回 `status=ready`、`version`、`instanceId`、`methods` 和 `maxFrame`。启动限时 120 秒，完成后才加载窗口。失败停止启动并给出脱敏提示。
3. stdin/stdout 使用 JSON-RPC 2.0，UTF-8 每行一个对象，帧上限 4 MiB。请求用非空字符串 ID 配对，握手后参数必须携带当前实例编号。只有 `task.event` 是单向业务通知。协议与实例不匹配时拒绝，标准输出不写日志。
4. 正常退出发送 `shutdown` 并关闭管道。意外退出最多重启一次，旧预览、未完成请求和授权失效。保留正在编辑的回答，通过 `study.receipt` 和 `draft.receipt` 核对已提交内容。断线不自动重复写入或付费请求。再次失联需重新启动应用。

## 数据与任务

`storage.snapshot` 创建并检查独立的 SQLite 副本，包含本机学习会话。日常导出的 Remna/1 和恢复前的自动备份仅含原八张表，确认恢复会清除本机会话。`backup.export` 与 `backup.restore` 仅通过用户目录下的 `.remna-transfer/library.remna` 交接。原生对话框选择目标，恢复要求 `confirm=true`，提交前写入唯一的 `before-restore-<UUID>.remna`。超帧的草稿选择使用与资料相同的一次性文件。

M10 的会话创建、按序分页、提交与重新授权仅供 Python 学习层调用。重启不发送历史或恢复工具权限。`task.start` 不接受自定义会话、角色、消息列表或工具结果。面试入口通过指定的会话和当前授权编号访问，原始消息与工具定义仍由 Python 提供。

已开放 `library.list`、`deck.create/rename/delete`、`card.create/edit/delete/answer`、`review.queue`、`practice.queue`。非空分类通过 `deck.delete` 的 `moveTo` 事务迁移，编辑与读取背面须带 `id` 和 `revision`。列表及正式队列支持分类筛选和 `offset/limit`，返回后端时间、计数及下一到期时间。

`review.preview` 返回冻结时间、背面和四档候选。`review.confirm` 接受 `attempt`、`grade` 和可选 `result`，`practice.record` 还需要卡片引用。重复确认返回 `replayed`，相同尝试的冲突内容被拒绝。恢复后未提交的预览作废。

`document.import` 接收 `title` 与 `text`，或 `title`、`format`、`token`。文件仅从 `.remna-transfer/<UUID>.upload` 读取一次，拒绝链接，限 50,000,000 字节。PDF 首次导入或提供的 `expectedId` 不匹配时返回 `requiresConfirmation=true`、候选 ID 和样段，不写入。核对后重新提供文件及确认的 `expectedId`。相同 ID 复用历史分段和进度。`document.list/get`、`draft.list` 分页读取，`card.citation` 按卡片取引文。分段保存仅供 Python 内部调用，`draft.accept` 接收 `documentId` 与用户审核的 `cards`。

`settings.read/save` 使用 `text` 或 `speech` 配置。`settings.probe` 仅用于文本。普通对话通过后，分别验证 JSON 输出和模型对 `ping` 工具的识别，最终一次返回 `{ "chat": true, "json": true, "tools": false }` 这样的结果。后两项独立取值，`false` 表示本次未验证。对话失败或探测超时返回错误。客户端只展示本次结果，不解析服务商文案。

私有 fd 3 使用独立双向管道，逐行 JSON 限 64 KiB，按 `instanceId`、请求 ID、用途、服务地址与版本核对。新密钥引用单次有效 15 秒。读取设置只返回配置元数据，不解密密钥。凭据操作被拒绝时返回 `-32010`，不关闭管道。

每次凭据请求最多等待 10 秒，包含排队时间。超时返回 `-32014`。请求超时或被取消后，尚未发出的请求作废，已经发出的请求由原任务收完并丢弃迟到的回复，随后才发送下一条。不会自动重试保存，超时后可重新读取核对。管道断开、回复格式损坏或身份不匹配时关闭管道，返回 `-32015`。卡库仍可使用，完整退出并重开应用可重建管道。

`speech.begin` 声明 UUID 与原始总字节数，`speech.chunk` 从 0 连续编号，每块最多 512 KiB 原始音频，`speech.transcribe` 只消费完整录音。120 秒未提交则清理。`operation.cancel` 按请求 ID 取消探测、上传或转写。资料文件由主进程写入受限中转文件，解析在工作线程进行。

`task.start` 受理 `answer.grade`、`cards.generate` 和 `interview`。批改与资料制卡同类替换、异类并行。面试按会话互斥，新请求不会顶掉同场的在途运行。`task.event` 中状态事件的 `seq` 从 1 开始。桌面忽略重复通知，发现跳号或收到终态时查询 `task.status`。正式批改反馈仅随完成状态回传。保留当前实例最近 64 个终态，重启即清空。`task.cancel` 撤销提交资格后中断执行。恢复备份会清掉旧反馈，保留本次取消的回执。

## M8J.5 批改预览

- `initialize` 结果可声明 `gradePreview: true`。只有支持此能力且注册了更新回调的批改任务才由主进程在 `task.start` 附上 `preview: true`。制卡任务不得申请预览。未声明能力时继续通过完成状态获取反馈。
- 临时 `task.event` 只包含 `instanceId`、`taskId`、`kind: "answer.grade"`、`type: "preview"`、正整数 `revision` 和 `preview`。预览含 `feedback` 文本前缀和 `covered`、`missing`、`errors` 三个数组中的完整字符串。无判定、建议评级、推理、原始模型消息或工具参数。按最新版本整份替换，间隔至少 50 毫秒。
- 预览不分配 `seq`，不影响 `task.status`，跳过版本无需补查。客户端只处理受理、开始后且尚未结束的同实例、同任务的新版本。结束、取消、失败、离开或断线时清除。预览不进入完成回执、正式复习、日志或备份。
- 只有文本设置允许关闭流式请求。`stream: false` 随配置保存并参与版本检查。缺省为开启，连接探测始终使用普通请求。语音配置不变。

## M8J.1–M8J.5 三层重构与协议兼容

**M8J.1 已接入**　批改、制卡和连接探测经 [OpenAI 兼容适配器](../apps/agent/ai/openai_compatible.py)发送。[语音转写](../apps/agent/backend/speech.py)只共享 HTTP 传输，继续独立取得授权。模型用量留在任务内存中。模型失败仍按原有 v2 错误类别返回。

**M8J.3 统一入口**　保持 v2 方法、字段、握手及终态语义。当前桌面 [Task 类型](../apps/desktop/src/shared/tasks.ts) 中的 `version: 1` 是界面消息版本。[任务适配器](../apps/desktop/src/main/sidecar/backend-tasks.ts) 校验它，将 `method` 映射为 `kind`，再发 `task.start`。Python 根据已登记的业务意图构造 `LearningAgent.prompt` 的输入。禁止公开通用 Prompt、任意工具调用、原始历史或系统提示词入口。

`backend/server.py` 在启动时装配服务。`backend/tasks.py` 只对接学习层的业务意图、句柄与公开事件。`learning_agent` 按固定入口装配规则与受限工具，`agent_core` 管理执行，`ai` 通过受信适配器请求指定服务。三层之间使用进程内调用。普通学习、备份与转写沿用独立命令。

Electron 继续管理系统凭据和原生文件授权。Python 凭据服务沿用 fd 3，按用途及配置版本解析授权。`ai` 只在实际 HTTP 发送期间通过注入的适配器使用所需凭据。禁止向 AgentState、模型消息或工具返回密钥。

| 外部语义 | Python 内部映射 | 客户端可见结果 |
| --- | --- | --- |
| `task.start` | 一次用户动作对应一个 AgentRun，沿用 `taskId`。受理时绑定当前实例、动作、来源和模型配置版本 | 先返回 `accepted`，再发一次 `started`。参数不合法直接拒绝，不产生运行 |
| `task.event` 状态事件 | 只投递核验后的公开事件。模型轮次、读取工具和暂存候选均不推进进度 | `seq` 单调递增。仅事务提交后报告 `progress` 中的 `completed` 和 `total`，终态为 `completed`、`failed` 或 `cancelled` |
| `task.status` | 读取当前实例的最近状态。批改成功后才附反馈。资料进度的持久依据是已完成段和草稿 | 跳号、终态对账。重启后重读资料，旧运行 ID 不会恢复调用 |
| `task.cancel` | 定向调用 `abort`。先撤销资格，再中断工作。重复取消无新增终态 | 保留已提交段，不发布迟到结果 |

**内部事件不会逐条转发。** 一个资料任务可结束多个模型循环，只有学习层确认覆盖范围并完成事务才发布成功。内部 `agent_end`、工具钩子、Token 用量及模型增量均不占用 `task.event` 的 `seq`。M11 出题即使启用流式接收，也只在出题结果完整并核验后展示题目。若后续需要公开细分进度或用量，先定义脱敏字段与能力协商。

`save_drafts` 是进程内的模型工具，只返回待核验的提交意图。它不新增 RPC，`draft.accept`、`review.confirm` 始终由用户操作触发。M8K 已增加资料引导的白名单操作，11B 扩展到面试，13C 按需开放查重预约。新增能力须通过握手声明并同步校验客户端契约。具体时机见[开发版第 3 节](learning-agent.md)。

## M8K 资料引导

握手 `methods` 列出 `task.steering` 和 `task.steer`。前者按 `taskId` 与 `documentId` 获取当前要求、待处理要求、队列版本及下一可用段号（从 1 开始）。后者另传 `operationId`、`expectedRevision`、`instruction`。完整替换限 500 个 UTF-16 单元，空串恢复默认，`null` 撤回待处理要求。命令由发起任务的窗口提交，不产生模型请求或进度事件。

每次修改和冻结输入都会推进版本。冲突时刷新后由用户重新确认。每次运行最多保留 1024 份操作回执，相同操作返回原回执。末段冻结后 `nextSection` 为空，不再接受修改。终态、替换或取消释放队列，断线后不重放。

## M9A 本次工作目录

渲染进程只能打开目录选择器或按本次选择编号解除。主进程经 `workspace.select` 将原生选择结果交给 Python。返回随机编号和目录名，绝对路径不进入渲染进程。选中时只核对目录身份。没有项目扫描、模型请求、进程目录切换或数据库写入。

`workspace.release` 按编号撤销，旧编号不能误撤新目录。更换目录、离开面试会话、页面重载、后端退出、恢复资料库均使本次授权失效。目录工具不暴露为 RPC。

## M11 项目面试通信

沿用 v2，通过握手方法表和[桌面白名单](../apps/desktop/src/shared/interview.ts)校验请求。[面试服务](../apps/agent/backend/interviews.py)管理授权和状态。`interview.next`、`interview.review` 和 `interview.cards` 是 Python 内部动作名。桌面提交用户的操作和目标引用，不能指定任意 Prompt、上传拼接历史、替换评价正文或调用文件工具。

- `interview.projects` 返回项目名、ID、修订号、会话数、目录显示名和来源分类 ID。`interview.saveProject` 接收 `name`（1–80 个 UTF-16 代码单元）与 `sourceDeckId`（可空）。编辑时同时传 `id` 和 `expectedRevision`。可选的 `workspaceId` 只接受当次选择编号，省略保留、传 null 解除。`interview.deleteProject` 校验 ID、版本及项目为空。
- `create` 和 `import` 均提交 `projectId`、`projectRevision`。创建或恢复时，只要来源包含代码目录，就要传 `workspaceId`。仅用卡片分类时省略该字段。普通 `resume` 另传原 `sourceDeckId`（可空）。新建、导入、再练时入库目标 `deckId` 允许空串，编辑和接受草稿必须指定有效分类。创建、恢复及再练成功时返回本场 `grantId`，重复请求不重新授权。主进程按后端实例、会话、场次和授权号核对任务及释放请求。
- `interview.list` 每页至多 20 场。列表和快照均包含 `projectId` 与会话原来的 `workspaceName`、`sourceDeckId`。`interview.get` 返回进度和一场的最多 10 题，可指定 `reportId` 或 `batchId` 读取历史版本或批次。`interview.evidence` 返回已引用的原始调用和结果，`interview.citation` 只按有效的卡片 ID 和修订号查来源。
- `interview.command` 要求 `sessionId`、`operationId`、`expectedRevision` 和 `action`。`create` 从版本 0 开始，`resume` 核对原来源和服务。`answer` 先保存原答，`skip` 标记跳过，`stop` 冻结问答，`pause` 撤权，`end` 放弃剩余草稿并结束，`delete` 删除本机会话。`edit`、`reject`、`accept` 按草稿版本执行，确认还复核重复提示。成功回执返回 `revision`。
- `task.start` 使用 `kind=interview`，提交 `taskId`、`sessionId`、`grantId`、`expectedRevision` 和动作 `next`、`review` 或 `cards`。制卡还带 `reportId`、`reportVersion`、`pointIds`。模型返回只写入会话，终态后重新读取快照。当前动作所需材料超过预算时返回 `reason=budget`。复盘以已核对题数报告进度。
- `task.steering` 和 `task.steer` 使用 `sessionId`、`interviewId` 与 `grantId` 定位本场授权，沿用方向队列的独立修订号。`nextSection` 在面试中指下一道允许调整的题号。

| 阶段 | 桌面提交 | 后端处理与返回 |
| --- | --- | --- |
| 11A | 项目版本、按需选择的目录编号、主题、可选目标分类、服务确认。后续操作带会话标识、操作编号和预期版本，答题另带当前轮和文字 | 建场、出首题、保存原答、跳过、暂停、恢复、结束提问、结束会话和删除。返回稳定进度，按页回看。重新打开页面不发模型请求 |
| 11B | 提交并继续、跳过并换题或提交并结束。调整方向走 `task.steering` / `task.steer` 的会话目标 | 继续时至多启动一次出题运行。方向绑定会话与授权代次，使用独立队列版本。展示题序、剩余题数、考点、历史可用范围和方向生效状态 |
| 11C | 结束提问后查看记录，确认复盘范围、服务和授权，发起复盘或继续未完成部分 | 按冻结的问答版本核对已答轮次，按批提交。返回报告编号、版本、覆盖与缺失轮次、进度和状态。按页读取总评、逐题评价、依据和复习点 |
| 11D | 传报告编号 `reportId`、版本 `reportVersion`、选中点 `pointIds` 及确认操作，允许只重试指定失败批次 | 核对同场、当前完整报告及选择范围，按关联编号回取评价、原文和依据。拒绝过期版本和跨场复用。按页读取候选与来源 |
| 11E | 草稿编号、版本、编辑后的卡面、分类、勾选及重复项决定 | 事务复查草稿归属与版本，返回接受回执。按卡片和版本本机回查原答与报告条目。不得伪造资料 `documentId` 或提交正式评级 |

**状态与回执。** 结束提问、复盘、生成草稿、入库分别受理。每个写操作都检查实例、目标会话、操作编号和预期版本。重复请求只返回对应操作的原回执，同号异内容拒绝。读取旧报告、翻页或恢复窗口不触发模型。分批复盘中断保留进度，新报告完整发布前不替换旧版本。已失效的报告选择不能启动新一批制卡。

**断线与取消。** 模型运行沿用任务受理、状态查询、事件序号、取消和唯一终态。每个会话最多一个在途运行，等待用户时释放运行。同一实例仍保留回执时，完全相同的面试 `task.start` 在应答后按原序号重发最近的状态通知，不重复调用模型。取消后，所有复盘批次都失去提交资格，已完成的批次保留。只将已提交结果对外发布，事件不带代码、原答、报告正文或工具载荷。断线后按持久化进度和操作回执对账。重连不重放已发请求，不能恢复旧授权。确认新服务接收历史前不外发。

## M12 多场会话与上下文

以下变更覆盖 M11 的单场寻址方式。沿用同一个 Python 子进程和 v2 通道。Electron 只传用户选择、目标和版本，不拼接上下文或上传任意摘要。方法和参数变化须同步更新握手、桌面白名单和请求校验，能力不匹配时停止新操作。

| 交互 | 桌面提交和显示 | Python 核验与返回 |
| --- | --- | --- |
| 开场和继续 | 区分继续当前场、同会话再练和新建会话。展示主题、服务、旧考点使用范围与未完成事项 | 为新场分配稳定 `interviewId`。同会话独立题序和方向，原场仍可复盘和审卡。新会话不继承权限或历史 |
| 读取与修改 | 按会话列出场次，查询和写入定位到目标场。报告、草稿和依据带原版本引用。结束整份会话或删除时确认影响范围 | 所有场次操作校验 `sessionId` 与 `interviewId` 的关系。写入另核对操作签名和预期版本，任务与引导核对授权代次。旧请求不得自动映射到最新场 |
| 运行准备 | 展示要发送的场次与范围。额外模型摘要标明接收服务、可能的费用和跳过选项。可调整方向和取消 | 先在本机计算。需要同意时返回可核对的范围和版本，未经同意不外发做摘要。确认过期重新计算，拒绝则按本机预算继续或提示缩小范围 |
| 运行与恢复 | 区分整理中、正在出题、复盘已覆盖题数和制卡批次。重连先取本机进度 | 沿用原任务与唯一终态。摘要和按题取原文不占题额，也不写入新回答。最终请求前核对方向、授权、版本和预算。失败或重启不重放计费操作 |

**实际字段。** [桌面契约](../apps/desktop/src/shared/interview.ts)和[命令服务](../apps/agent/backend/interviews.py)共同校验。首场 `interviewId` 等于 `sessionId`。列表每行一场，按会话显示，第几场见 `number`。除 `create` 外，场次命令、`interview.get`、`interview.evidence`、面试任务与方向查询和更新都要求两个 ID。`interview.citation` 仍按卡片版本查询，返回原场 ID。

- `interview.command` 的 `again` 携带当前场的 `grantId`、新 UUID `newInterviewId`、`topic` 与 `deckId`。沿用项目和服务，撤销旧场授权、重建方向队列，按新 ID 查询获取新的 `grantId`。不自动调用模型。`clearSummaries` 只清会话摘要。`end` 和 `delete` 影响整个会话。
- `interview.get` 返回 `sessionInfo`（总场数、待审数、是否还有提问中的场次、摘要份数）和 `context`。可出题时预览 `sources`、`fingerprint` 和 `canSummarize`。未获授权时无旧场考点。仅 `next` 可附 `history`，包含本次预览的 `fingerprint` 和布尔值 `summarize`，省略整个字段表示不带旧场考点。指纹失效时重新预览。仅允许额外调用时可显式选 `true`。
- 同意带入旧场考点时，`next` 进度 0/1 表示整理中，1/1 后准备提问。`review` 的进度仍是已核对题数和全部已答题数。整理和出题共用取消及终态，重连不重放。

**12D 运行配置只在 Python 内构造。** `task.start` 沿用白名单动作，桌面不能传入 `RunConfig`、提示模板、工具列表或技能路径。按场、题号、报告版本和选点准备原文由后端完成，M12 和 M13 不提供模型回查工具或通用历史 RPC。客户端回看仍用 `interview.get`、`interview.evidence`、`interview.citation` 等具名业务查询。

进度通知仅含状态与计数，原答、摘要、工具输出及凭据不进事件或日志。删除摘要不删除会话。整份会话删除或恢复成功后，撤销关联授权并清理本机场次、摘要、回执与来源链接。

### M13 · 输入与本机查重

- **13A**　语音沿用 `speech.*`，桌面核对会话、场次、授权和当前题。只把用户提交的文字交给 `answer`。
- **13B**　`interview.command` 新增 `import` 与 `resumeImport`。[导入](../apps/desktop/src/shared/interview.ts)在版本 0 提交 `projectId`、`projectRevision`、`sessionId`、`operationId`、`topic`、`deckId`、`base`、`model` 和 1–10 组 `pairs`。每组 `question`、`answer`、可选 `reference` 分别最多 800、4,000、2,000 个 UTF-16 代码单元。恢复提交场次标识、操作号、预期版本和服务。两者均不接受 `workspaceId`。查询返回 `imported`，离开时 `interview.release` 仅按 `sessionId`、`interviewId` 和 `grantId` 释放对应授权，迟到请求不能撤销新授权。
- **13C**　[预约](../apps/desktop/src/shared/follow-up.ts)通过 `task.followUp` 提交父 `taskId`、`operationId`、独立的 `expectedRevision`（初始 0）、`action` 和来源。来源为 `documentId` 或 `sessionId`、`interviewId`、`grantId`。`checkDuplicates` 预约，`null` 撤销。回执返回 `revision` 和可空的 `childTaskId`。父任务关闭后拒绝新预约。
- `task.followUpStatus` 按父任务、原来源和 `childTaskId` 返回 `status`、可空的 `batchId`、`checked` 与 `matches`。状态为 `queued`、`running`、`completed`、`empty`、`failed` 或 `cancelled`。子任务可通过 `task.cancel` 单独取消。不追加父任务事件，重启后不补跑。
- 手动 `draft.check` 接收 `documentId` 和 `cards`（每项含 `id`、`front`、`category`），或 `sessionId`、`interviewId`、`batchId`，返回同一结果结构。资料大请求复用一次性中转文件。`draft.accept` 事务复查最终题面，只有用户明确确认重复后才允许 `allowDuplicate`。

**M14–M15 计划。** 学习提示按用户选择显式提交。M14C 才计划引入模型工具 `read_session`，默认关闭。届时桌面只提交用户另行授权的范围，Python 核验来源和权限，工具不作为桌面方法暴露。评估不增加后台上报。
