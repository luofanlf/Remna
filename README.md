# Remna

Remna 是一款面向技术面试与编程自学的 macOS 双面卡片应用。用户导入自己的笔记，确认 AI 生成的卡片，用语音或文字回忆答案，再根据批改反馈选择下次复习时间。

**M8J 已切换到 Python 本地后端。** Electron 启动一个随应用退出的 Python 子进程，通过私有标准流 JSON-RPC 调用它。卡库、FSRS、资料、备份、模型和 Agent 都在 Python 内运行。桌面负责界面、录音、原生文件交接、系统凭据和进程管理。验证范围见[交付记录](docs/delivery.md)。

**Learning Agent 三层架构**　批改、资料制卡和项目面试都从 [LearningAgent.prompt](apps/agent/learning_agent/agent.py) 进入。Python 按固定入口装配[批改和资料制卡](apps/agent/learning_agent/actions.py)或[面试各阶段](apps/agent/learning_agent/interview.py)的规则，模型在授权范围内自行选择工具，[通用循环](apps/agent/agent_core/agent.py)执行模型和工具调用，[模型适配层](apps/agent/ai/openai_compatible.py)负责协议转换。三层共用一个 Python 子进程，语音转写单独授权。

**闪卡和 AI 面试**　在侧栏顶部切换空间。「闪卡」保留复习、加练、分类和导入笔记的「AI 制卡」。「AI 面试」按项目和会话组织记录。新建项目时可关联本地代码仓库、一个卡片分类或两者。只导入已有问答可以不选来源。

**开始面试**　选中项目，点「新建会话」，填写主题并核对来源和模型服务。确认后助手可只读查询获准的代码或卡片，逐题提问。每题可以打字或录音，转写后可修改，提交时才记作原答。结束后按需生成复盘，选择值得复习的知识点，审核草稿后入库。下次翻面可回看当时的原答、评价和当时的依据。[完整示例](docs/learning-agent-product.md)和[后续计划](docs/plan.md)可供对照。

如果已有面试记录，点「导入已有问答」，逐题核对问题、回答和可选的参考资料。导入只在本机保存，不需要项目目录。点「生成复盘」后才向文本服务发送问答。没有参考资料的题保留在报告里，标为待核实，不用于制卡。资料和面试制卡期间都可以预约「完成后检查重复题」，只在本机检查本次新增草稿。

使用支持工具调用的文本模型。确认开始或恢复前，请核对接收服务和来源范围。文件名、代码片段、所选分类中的卡片正背面片段及已提交的问答可能发送到该服务。保存关联不会触发查询或模型请求。离开会话会撤销权限，重新打开可离线回看。含代码的会话恢复时须重选原目录。修改项目关联只影响新会话，目标分类可在草稿审核时决定。

**多场面试（M12）**　结束提问后可以在[同一会话再练一场](docs/learning-agent-product.md#同一个项目再练一场会记得什么)，也可以从空白开始。未复盘的回答优先保留原文，出题前可勾选已完整复盘的旧场考点。默认在本机整理，额外调用模型精简前需另行同意。M12 统一五个动作的运行配置，复盘和制卡由应用按引用提供原文。模型主动回查会话留到 M14C。详见[上下文设计](docs/learning-agent.md#m12-按复盘状态构建上下文)与[实施顺序](docs/plan.md)。

## 开发文档

- [产品范围、界面与验收场景](docs/product.md)
- [系统架构、Agent 三层依赖与数据恢复](docs/architecture.md)
- [Learning Agent 运行与工具契约](docs/agent.md)
- [Python 本地后端、桌面协议 v2](docs/python-sidecar.md)
- [产品版 · AI 可以自己做什么，哪些步骤由你决定](docs/learning-agent-product.md)
- [开发版 · 三层架构、重构顺序与验收](docs/learning-agent.md)
- [开发顺序、检查点与验收清单](docs/plan.md)
- [独立 QA 验收要求与报告模板](docs/qa-acceptance.md)
- [仓库协作与 Git 同步约定](AGENTS.md)

桌面使用 Electron、React 和 TypeScript，Agent 使用 Python。资料与学习记录保存在本地。用户自行配置模型服务，Remna 的自研 Agent 负责按需调用学习工具。FSRS 负责计算复习间隔，最终评级由用户选择。

## PR 检查

按[分支与交付约定](AGENTS.md#分支与交付)，小型体验修复和日常文档更新在分支规则允许时直接在最新 `main` 上自检并推送。直接推送不会触发下方的 PR 检查。大型开发和交付流程调整使用工作分支，Codex 自动创建或复用本次任务的 PR。

发往 `main` 的 PR 由 [GitHub Actions](.github/workflows/ci.yml) 在 Ubuntu 上运行 `Remna checks`。同一 PR 有新提交时取消旧任务。安装锁定依赖后依次执行以下命令。

```sh
pnpm typecheck
pnpm test:backend
pnpm test
pnpm build
```

`test:backend` 覆盖 Python 后端、SQLite 迁移和模型测试工具的离线自检。桌面单测已包含子进程协议与 preload 回归，CI 无需再跑一次 `test:migration`。构建只生成桌面应用的代码包，不启动 Electron，不打包 DMG，也不调用真实模型。

Codex 在开发任务中按[自动合并约定](AGENTS.md#自动合并与独立-qa)跟进自己的 PR。独立 QA 按变更范围复验，涉及桌面流程时在 macOS 上使用隐藏窗口。最新提交的 CI、必需检查和 QA 均通过，且审查与分支规则允许后，Codex 合并该提交并核对 `origin/main`。用户可以随时要求保留 PR 供人工审批。其他人的 PR 不会被自动处理。

## 本地开发

实测 macOS 26.5.2 arm64、Node.js 22.22.1、pnpm 10.11.1。锁文件包含 Electron 40.10.6、electron-vite 5.0.0、React 19.3.1、TypeScript 5.9.3。

开发时默认用 `/usr/bin/python3`，需要 Python 3.9 或以上，可用 `REMNA_PYTHON` 指定绝对路径。开发模式将[PDF 依赖](apps/agent/requirements-pdf.txt)安装在项目下，按需加载。安装包自带解释器与依赖。

### 日常体验用 Remna Preview

首次准备依赖后，在仓库根目录运行 `pnpm dev:preview`。可以让正式版保持打开。

```sh
pnpm install --frozen-lockfile
python3 -m pip install --target apps/agent/dist/pdf -r apps/agent/requirements-pdf.txt
pnpm dev:preview
```

窗口标题为 Remna Preview，侧栏顶部标有「预览」。第一次打开会创建「设计拾遗」和「代码札记」两组共 6 张示例卡。进度、模型设置、翻页提示保存在独立目录 `~/Library/Application Support/Remna Preview`。重启会保留你的修改，删除的示例不会补回。不会复制正式版的资料和密钥。AI 服务需单独配置，真实请求可能计费。

预览窗口直接加载本机开发服务，固定使用 `127.0.0.1:5187`。修改样式和多数 React 组件后会热更新。变更组件结构可能重置输入，改 Electron 主进程、preload 或 Python 时先保存内容，再退出预览并重新运行命令。无需打包或重装。

**普通开发模式**　`pnpm dev` 和安装版默认共用 `~/Library/Application Support/Remna`，切换前请先退出另一方。新版首次打开已有库会锁定目录，检查可用空间并保存 `before-vN.sqlite`，在临时副本试迁移，核对后再使用原库。空间预检要求至少有数据库逻辑大小三倍的空闲容量。保留原库及配套 WAL、备份和 `backend-v2.ready`。若提示校验失败，请停止使用该目录，保全文件后检查版本与完整性。

### 按影响范围验证

按[验证分级](AGENTS.md#预览与验证分级)选择[相关用例](docs/qa-acceptance.md#日常自检)。同一功能连续调整后统一自检。下列命令按需选用。端到端测试需要 macOS 图形会话，默认使用临时资料库、模拟服务和隐藏窗口。

```sh
pnpm e2e:focus tests/page-turn.spec.ts  # 只验翻页
pnpm e2e:focus tests/preview.spec.ts    # 预览隔离与重启
pnpm e2e                                # 全量后台窗口回归
pnpm check:release                      # 发布前完整检查，不生成 DMG
```

`pnpm check:release` 已包含类型检查、Python 后端、桌面单测和 `pnpm e2e`。后者会构建一次。单独验证迁移可用 `pnpm test:migration`，覆盖后端、客户端进程、协议和 preload，使用[冻结的兼容样例](tests/fixtures/m7/remna-1.json)。真实激活、系统授权和原生弹窗需单独验收。可见窗口测试 `pnpm e2e:visible` 遵守[后台 QA 约定](AGENTS.md#后台开发与-qa)。

以下命令额外验证打包的 Python 子进程，可在 Apple Silicon Mac 上运行。

```sh
sh apps/desktop/scripts/sidecar.sh
REMNA_TEST_BACKEND="$PWD/apps/agent/dist/remna-agent/remna-agent" python3 -B -m unittest discover -s apps/agent -p test_backend.py
REMNA_TEST_BACKEND="$PWD/apps/agent/dist/remna-agent/remna-agent" pnpm --filter remna test src/main/sidecar/credentials.test.ts src/main/sidecar/backend-tasks.test.ts
```

## 真实文本模型测试

在 Mac 上按登录账户配置一次。需要 pnpm 和 Xcode Command Line Tools，无需打开或安装 Remna。这个可选测试使用 [DeepSeek 官方 API](https://api-docs.deepseek.com/zh-cn/)，与桌面应用、编程助手自己的模型设置分开。

1. 在 DeepSeek 开放平台创建单独的测试 Key，按可用选项限制权限和额度。确认当前检出可信。在自己的终端进入仓库，运行 `pnpm test:live:setup`。看到 `DeepSeek QA API Key (hidden):` 后粘贴并回车，输入不会显示。不要把密钥放进命令、环境变量、聊天、截图或仓库。配置只检查本机保存与读取，不发网络请求。
2. 以后在同一账户下运行 `pnpm test:live`，或让 Agent 在仓库根目录执行一次。需要能访问登录钥匙串和 DeepSeek 的本机终端。若沙箱阻止访问，可单独授权该命令。钥匙串被锁定时由本人解锁。不要将密钥发给 Agent 排错。
3. 换 Key 时重新执行配置。运行 `pnpm test:live:clear` 可清除本机测试凭据。停用时还应在服务端撤销 Key。

**范围及费用**　每次创建临时库，用合成的 Redis 样例检查同义回答批改和 AOF 草稿生成、原文引用，不确认评级或入库。输出通过情况、预览耗时和请求尝试数。批改最多 1 次，制卡最多 6 次（含兼容重试）。每次请求设置 `max_tokens=2048`，关闭思考模式。真实调用按服务商计费，次数限制不能保证金额。正常结束后清理临时库。退出码 0 表示两项通过，1 表示执行或验收失败，2 表示未配置或凭据不可用。

**密钥边界**　[配置脚本](tests/live/setup.sh)在 `~/Library/Application Support/RemnaLiveQA/` 安装本机签名的[发送程序](tests/live/request.m)。密钥保存在登录钥匙串的 `app.remna.live.deepseek` 项中。仅发送程序读取密钥，固定向 `https://api.deepseek.com/chat/completions` 调用 `deepseek-flash`，不跟随重定向。普通运行不会重新编译发送程序。[测试脚本](tests/live/run.py)通过私有连接交换请求和响应，不接收认证头，不打印模型原文。本机同账户下能执行该程序的工具也能消耗额度，只允许可信工具运行。

这项测试复用学习 Agent、模型协议解析和草稿保存流程。桌面应用的网络连接、界面、应用凭据、麦克风和转写仍按[真机专项](docs/qa-acceptance.md#c-组--真机专项单独给结论)另验。普通 `pnpm test:migration` 包含此命令的离线回归，不会调用真实服务。

## 本机安装与打包

在 Apple Silicon Mac 上执行 `pnpm dmg`。构建脚本使用 /opt/homebrew/bin/python3（实测 3.13.7），也可用 REMNA_BUILD_PYTHON 指定 arm64 Python 3.13 的绝对路径。首次构建会在 apps/agent/dist/venv 下安装[固定版本的打包工具](apps/agent/requirements-build.txt)，需要联网。安装副本已包含解释器。从 `apps/desktop/release/Remna-0.1.0-arm64.dmg` 中将 Remna 拖到「应用程序」。应用使用本机临时签名，未做 Developer ID 签名和 Apple 公证，仅用于自测。构建会覆盖相同版本的镜像。

可指定从 DMG 复制出的应用来做回归，以下命令假设已拖入「应用程序」。测试使用临时资料库、模拟钥匙串、本机 HTTP 服务和合成音轨。根目录的 Playwright 配置会在启动前检查安装包是否包含后台开关，缺少开关的旧包会被拒绝。

```sh
REMNA_PACKAGED=/Applications/Remna.app/Contents/MacOS/Remna pnpm exec playwright test
```

将 `REMNA_REAL_TIME=1` 加到上述命令前，可让导入卡片的回归用例等待一分钟实际到期。默认只改变测试库中的到期时间和窗口时钟。

## 使用本地卡片

默认进入「今日复习」，有待复习卡片时直接显示第一张。空库可用侧栏顶部的「AI 制卡」导入笔记，或点击「创建第一个分类」，再点「新建卡片」填写正面和背面。点击列表中的问题开始浏览。点右上角「更多操作」可编辑或新建卡片。选中分类后，可以通过列表顶部的铅笔或卡片页的「更多操作」重命名或删除分类。删除非空分类需要先指定接收分类。

数据库默认位于 macOS 用户应用支持目录中的 Remna/remna.sqlite。Remna Preview 使用独立资料库，端到端测试使用临时目录。

点击活页纸右下角的折角，或向左上方拖动它来翻面。用 Tab 选中折角后，按回车或空格也能翻页。第一次手动翻面成功后，木刻小手会收起，换卡或重启应用后只留折角。AI 批改自动翻面会保留这次引导。开启系统的「减少动态效果」后直接显示背面。

「今日复习」包含到期卡与新卡。「自由加练」可随时开始，每轮至多 5 张。两种模式都在翻面后选择「重来、困难、良好、简单」之一，保存后自动换卡。只有今日复习会调整下次复习时间，加练只记录本次熟练度和可选批改。直接浏览时可用左右箭头换卡，无需评级。

## 文字批改

卡片正面始终可以输入回答。点击「AI 批改」时，若尚未配置文本模型，可按提示进入设置，已输入的回答会保留。也可直接点折角对照自己的回答和参考答案，不向模型提交。

点侧栏底部的「设置」，在模型设置的文本页填写 OpenAI 兼容 API 基地址（通常以 /v1 结尾）、模型名称和密钥，测试连接并保存。明确点击「AI 批改」后，Python 后端才会把问题、当前背面和用户回答提交给所选服务。批改失败可重试或直接翻面。

文本和语音分别保存 API Key。看到「已加密保存」后，可以直接使用原密钥。点「更换」输入新密钥，点「保存」后才会替换。点「删除」并确认，会立即移除本机保存的这把密钥，服务商处的密钥仍然有效。

文本页默认开启「流式输出」。服务分段返回时，回答框下方会逐步显示反馈预览。检查完全部内容后，卡片才会翻面并给出评级建议。取消或断流会清除预览，保留输入。只返回普通 JSON 的服务会直接显示最终结果。如果服务拒绝流式请求，可以取消勾选后保存。测试连接使用普通请求。

在「模型设置 → 语音」单独配置兼容 /audio/transcriptions 的服务和模型。也可直接从回答框的「语音输入」进入语音设置。只配置语音服务即可录音。结束录音会向该服务发送 WebM，转写完成后可编辑文字，翻面自评或提交给已配置的文本模型批改。

## 导入制卡

侧栏「AI 制卡」支持 Markdown、TXT、带文本层的 PDF 和粘贴文本。首次导入 PDF 需要先核对样段并确认。提取的文字保存在本机。首次导入可直接点击「配置文本模型」，保存后会回到当前资料。选择目标分类或采用 AI 建议，点击「生成卡片」。模型按段处理，能查询进度、分类和匹配的题目摘要。较长的段落先发开头，模型拿到本段完整原文后才能交候选。失败后重新打开资料可以继续。核对引用、修改问题和背面、勾选后确认入库。

「备份与恢复」可导出 .remna 文件，包含提取的资料原文、草稿、分类、卡片和学习记录。文件未加密，模型设置需在目标机器单独配置。SQLite v10 的面试项目、关联范围、学习会话、工具记录、操作回执、面试复盘与考点摘要、待审面试草稿和来源链接仅保存在本机，导出文件和恢复前的自动备份均不包含这些内容。已确认的面试卡片和卡面上的项目内容会进入备份。确认恢复会替换本地学习数据并清除这些会话及面试关联，恢复前副本写在应用数据目录的 `before-restore-<UUID>.remna`，每次恢复单独保留。
