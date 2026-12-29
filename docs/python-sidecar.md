# Python 伴随进程

[Python Agent](../apps/agent/agent.py) 负责制卡、批改、提示词和工具循环。桌面调用方式见 [Agent 协议](agent.md)。

**后续提案**　[Learning Agent 开发版](learning-agent.md)计划先拆分 Python 内置技能和执行循环，再逐步增加面试方法。面试会话由主进程保存，一次出题或整理对应一次短任务。新增方法必须先协商能力，不能通过现有方法夹带项目材料。下文仅记录已实现的协议。

## Sidecar 在 Remna 里做什么

Sidecar 是 Electron 在本机启动和管理的辅助进程。首次制卡或批改时，Electron 启动一个 `remna-agent`，后续任务复用，退出应用时一并结束。只浏览卡片或使用自评模式复习、加练时无需启动 Python。安装包携带解释器和依赖，用户无需另装 Python。

以一份两段的 Redis 笔记为例。Electron 从资料库取出第一段，交给 Python 组织提示词和工具循环。模型想查询已有问题时，Python 向 Electron 请求执行 `search_cards`。Electron 校验权限，返回有限的题目摘要。Python 交回候选卡片，Electron 核对引文、保存草稿并推进分段进度。第二段中途退出时，第一段仍可用。重新打开后由用户继续生成。

主动发起模型网络请求的仍是 Electron。选择云端模型时，当前任务需要的文字仍会发送给用户配置的服务。独立进程提供故障隔离，操作系统层面的文件与网络沙箱需另行设计。

## 进程边界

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

## 通信约定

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

## 启动与故障处理

开发模式使用 `/usr/bin/python3`，可用 `REMNA_PYTHON` 指定 Python 3.9+ 解释器绝对路径。打包应用只启动 `Contents/Resources/remna-agent/remna-agent`。构建命令见 [README](../README.md)。

并发首次调用共享一次握手。版本与能力确认后才发送任务内容。握手限时 5 秒，单卡 55 秒，单段 285 秒。用户取消时宿主先撤销该调用的访问权限并中断模型请求，再向 Python 发送取消通知。其他任务可继续运行。

进程异常退出或调用超时时，宿主清理该进程的全部待处理请求。下次用户发起操作时重新启动进程。制卡从首个未提交片段继续，批改失败保留回答并允许直接自评。退出应用时发送关闭请求并关闭管道，超时后仅终止本应用启动的子进程。
