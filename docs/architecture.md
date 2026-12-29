# 技术架构与数据约定

以[产品验收场景](product.md)为交付依据。下文按 0.1.0 实际代码记录。桌面依赖见 pnpm-lock.yaml，Python 打包工具见 apps/agent/requirements-build.txt。

**后续提案**　[项目面试制卡](learning-agent-product.md)计划由主进程管理只读项目来源、发送授权、问答与待审草稿。Python 继续按任务运行。确认后复用普通卡与正式复习路径。[开发版第 4–7 节](learning-agent.md)列出新增边界、迁移和备份策略，下文的数据表和权限仍为现状。

## 1. 工程结构

| 层 | 技术选择 | 职责 |
| --- | --- | --- |
| 桌面 | Electron、electron-vite、electron-builder、hdiutil | macOS 窗口、系统权限、打包 DMG |
| 界面 | React、TypeScript、Tailwind CSS、原生表单控件、Zustand | 双栏布局、卡面状态、输入草稿、任务进度 |
| 本地数据库 | SQLite、better-sqlite3、Drizzle ORM | 事务、迁移、队列查询与学习记录 |
| 学习 | ts-fsrs | 生成四档候选状态，应用最终选择 |
| AI | 自研 Python Agent、Zod、OpenAI 兼容协议 | 模型适配、工具调用、结构化结果校验 |
| 资料与语音 | PDF.js、文本解析、MediaRecorder、独立 STT Provider | 提取文本、保留来源、录音和转写 |
| 工程与测试 | pnpm workspace、Vitest、Playwright | 模块边界、固定时钟回归、模拟模型响应 |

```text
apps/agent/       Python 标准库运行时与构建依赖
apps/desktop/src/
  main/          应用生命周期、任务管理、授权工具、IPC、凭据
  main/sidecar/  子进程通信、调用授权、模型预算和结果校验
  preload/       contextBridge 暴露类型化操作
  renderer/      分类、列表、单卡、导入、设置
  shared/        跨进程类型、校验、队列和资料分段
apps/desktop/scripts/dmg.sh   macOS 镜像制作与校验
tests/            Electron 端到端场景
```

主进程的 database.ts 负责迁移和装配，reviews.ts 与 scheduler.ts 管理正式学习，agent-tasks.ts 驱动整份资料的分段任务和单卡批改。agent-tools.ts 在宿主校验并执行工具，provider.ts 负责凭据和网络请求。详见 [Agent 任务协议](agent.md)与[Python 伴随进程](python-sidecar.md)。学习调度可以脱离网络和 Electron 运行。共享类型不依赖 UI、数据库驱动或模型 SDK。

## 2. 进程与接口

```mermaid
flowchart LR
  UI[React 界面] --> Bridge[Preload 类型化接口]
  Bridge --> Main[主进程应用服务]
  Main --> Learning[学习与调度]
  Main --> Task[主进程任务管理器]
  Task --> Host[主进程客户端]
  Host <-->|标准流| AI[Python Agent]
  Task --> Library[资料与卡片服务]
  Main --> Speech[语音转写]
  Host --> Tools[授权工具]
  Tools --> Library
  Host --> Provider[主进程模型适配器]
  Provider --> Model[用户配置的模型]
  Library --> DB[(SQLite)]
  Learning --> DB
```

启用上下文隔离，关闭渲染进程的 Node 访问。Preload 仅暴露确定的操作。主进程验证调用窗口、参数、对象归属和任务范围。资料正文、卡片 Markdown 与模型输出按不可信内容渲染。用户选择文件后，渲染进程通过 File API 读取，PDF.js 使用本地 Worker。模型无法获取文件系统路径。

| 操作 | 输入与返回 | 约束 |
| --- | --- | --- |
| library / list | 返回所有分类及卡片摘要 | 界面按分类和时间筛选，无背面 |
| answer / preview | 卡片 ID 与版本 → 背面或带调度候选的预览 | preview 只接受到期卡和新卡 |
| runTask / answer.grade | 卡片版本和最终文本 → 反馈 | 请求前后校验版本，切卡时取消 |
| library / rate | 预览 ID、评级和可选批改 → 更新后的摘要 | 事务内去重和校验 |
| library / practice | 练习 ID、卡片版本和可选批改 → 更新后的摘要 | 只写练习日志 |
| runTask / cards.generate | 文档、分类与要求 → 进度和终态 | 从首个未完成段继续，桌面端用 batch 读取草稿 |
| cancelTask | 本次调用的任务 ID | 只取消匹配任务，忽略迟到结果 |
| library / accept | 文档 ID、勾选及编辑后的草稿 → 更新后的摘要 | 同一草稿只入库一次 |

区分权限拒绝、离线、模型返回格式错误、数据版本冲突和取消。失败时保留用户输入，展示可执行的恢复操作。

## 3. 持久化

业务实体使用稳定 ID。时间统一存为 UTC 时间戳，本地日期用于展示与当天练习统计。提取的正文进入本机 SQLite，原始文件保留在用户选择的位置。分类先做单层，每张卡归属一个分类，「全部分类」为查询范围。

| 实体 | 关键字段及约束 |
| --- | --- |
| decks | id、name、created_at |
| documents | 分段 JSON 的内容哈希、标题、正文及页码或段落位置 |
| completed_sections / drafts | 已完成分段、正背面、来源、建议分类、确认后的 cardId；同一草稿只入库一次 |
| cards | deck_id、front、back、revision，修改时递增版本，来源由 drafts.accepted_id 反查 |
| memory_states | cardId 唯一、FSRS 完整状态、dueAt、调度器及参数版本、revision；按到期时间索引 |
| review_logs | attemptId 唯一、cardId、卡片版本、复习时间、建议与最终评级、调度前后快照 |
| practice_logs | attemptId、cardId、练习时间、卡片版本。独立的 grading JSON 记录用户选择的 grade（1–4）和可选的 response、feedback，旧记录可能没有 grade |
| 独立的 text-model.json 与 speech-model.json | 模型名、服务地址和加密密钥，不随学习资料备份 |

正式复习也要关联当次回答和批改结果，保存用户确认的转写文本，默认清理原始录音。浏览只读。普通编辑保留记忆状态，已改为不同考点时建议新建卡。历史记录需能还原当时的答题依据，首版可随记录保存正背面快照。

## 4. 复习一致性

1. 查询范围内已入库的新卡和到期时间不晚于当前时刻的卡。按到期时间、稳定 ID 排序，新卡排最后。启动、唤醒、切换分类、确认后重查，按最近到期时间安排刷新。
2. 生成预览时冻结时钟、卡片版本、调度状态版本和参数。一次计算四个完整候选，连同尝试 ID 缓存在主进程。预览最长有效 5 分钟，候选到期后无法选择该档。
3. 确认时先查 attemptId。已提交则返回原结果。否则核验预览、卡片版本和调度版本。在同一 SQLite 事务内写正式日志并按版本更新状态，任一失败都回滚。用户确认的候选即写入的候选。
4. 同一卡片的并发提交只有一个版本更新成功。过期预览重新计算后请用户重新选择。启动后若预览丢失，按数据库重建。
5. 加练只写练习记录，浏览不写记录。模型、工具、转写和自评翻面均无权写正式调度状态。选择「重来」后到期的卡仍可在当天重新出现。

**关键测试**：固定时钟覆盖跨日和唤醒、两次确认、并发请求、事务中途失败、加练两轮后正式状态逐字段相同。TS 包版本与 FSRS 算法版本分别记录。升级时对旧状态与固定样例做回放，避免静默改变既有计划。

## 5. 本地数据与恢复

- 文本和语音服务分别配置地址、模型与密钥。主进程通过 Electron safeStorage 加密保存密钥，界面只显示配置状态。使密钥与服务地址绑定，修改地址后重新确认凭据。日志和导出排除密钥。
- 第一次调用前显示发送给哪项服务、发送何种数据。出题按需发送片段，批改发送题目、背面、回答与必要上下文。录音只交给配置的转写服务。浏览、自评与本地调度可离线使用。
- 备份包含数据库一致性快照、来源资料和版本清单，排除录音缓存与密钥。Remna/1 采用压缩的逻辑快照，校验版本及 SHA-256 后在 SQLite 事务中按依赖顺序替换，核验外键并将恢复前副本写入应用目录，失败整体回滚。
- 发布前用真实安装包验证麦克风授权与拒绝、密钥重启可读、数据目录可写、数据库升级和备份恢复。开发窗口能运行不代表安装包已通过。
