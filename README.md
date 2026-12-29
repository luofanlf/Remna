# Remna

Remna 是一款面向技术面试与编程自学的 macOS 双面卡片应用。用户导入自己的笔记，确认 AI 生成的卡片，用语音或文字回忆答案，再根据批改反馈选择下次复习时间。

**M8 已在隔离目录完成 8B–8I，桌面应用仍运行 M7。** M8 将把 Electron 收窄为薄客户端，由随应用启动的 Python 本地后端统一管理卡库、FSRS、资料、备份、模型和 Agent。先在隔离库演练，再一次性交接正式库。下文开发命令和使用说明对应当前实现。已验证结果见[交付记录](docs/delivery.md)。

## 开发文档

- [产品范围、界面与验收场景](docs/product.md)
- [方案 B 架构、数据交接与故障恢复](docs/architecture.md)
- [Learning Agent 任务契约与 M7 对照](docs/agent.md)
- [Python 本地后端、桌面协议 v2 与现有 v1](docs/python-sidecar.md)
- [产品版 · 升级后怎样学习、怎样用项目面试制卡](docs/learning-agent-product.md)
- [开发版 · 本地后端迁移、Agent 架构与逐步验收](docs/learning-agent.md)
- [开发顺序、检查点与验收清单](docs/plan.md)
- [仓库协作与 Git 同步约定](AGENTS.md)

桌面使用 Electron、React 和 TypeScript，Agent 使用 Python。资料与学习记录保存在本地。用户自行配置模型服务，Remna 的自研 Agent 负责按需调用学习工具。FSRS 负责计算复习间隔，最终评级由用户选择。

## 本地开发

实测 macOS 26.5.2 arm64、Node.js 22.22.1、pnpm 10.11.1。锁文件包含 Electron 40.10.6、electron-vite 5.0.0、React 19.3.1、TypeScript 5.9.3。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

制卡和批改首次使用时启动 Python 伴随进程。开发模式默认使用 /usr/bin/python3，需 Python 3.9 或以上版本，可用 `REMNA_PYTHON` 指定解释器绝对路径。无需安装运行时依赖。浏览、自评、加练和语音转写可独立使用。

v2 迁移测试需要先将[固定版本的 PDF 依赖](apps/agent/requirements-pdf.txt)装入隔离目录，首次准备时在仓库根目录执行以下命令。开发版 v2 使用隔离解释器，只在导入 PDF 时加载这些包。打包脚本自动安装依赖。

```sh
python3 -m pip install --target apps/agent/dist/pdf -r apps/agent/requirements-pdf.txt
```

退出开发窗口后可在仓库根目录执行下列检查。模型相关测试只监听本机回环地址，使用模拟服务和临时数据。端到端测试需要可用的 macOS 图形会话。

```sh
pnpm typecheck
python3 -B -m unittest discover -s apps/agent
pnpm test
pnpm test:migration
pnpm build
pnpm e2e
REMNA_REHEARSAL=1 pnpm e2e
```

`pnpm test:migration` 用 Electron 内置的 Node 加载实际的 SQLite 驱动，在临时目录回放[迁移基线](docs/delivery.md)。不启动窗口，不读取日常卡库，不连接真实模型。固定样例仅供比较，测试不会改写它们。

以下命令额外验证打包的 Python 子进程，可在 Apple Silicon Mac 上运行。

```sh
sh apps/desktop/scripts/sidecar.sh
REMNA_TEST_BACKEND="$PWD/apps/agent/dist/remna-agent/remna-agent" python3 -B -m unittest discover -s apps/agent -p test_backend.py
REMNA_TEST_BACKEND="$PWD/apps/agent/dist/remna-agent/remna-agent" pnpm test:migration
REMNA_TEST_BACKEND="$PWD/apps/agent/dist/remna-agent/remna-agent" pnpm --filter remna test src/main/sidecar/credentials.test.ts src/main/sidecar/backend-tasks.test.ts
```

## 本机安装与打包

在 Apple Silicon Mac 上执行 `pnpm dmg`。构建脚本使用 /opt/homebrew/bin/python3（实测 3.13.7），也可用 REMNA_BUILD_PYTHON 指定 arm64 Python 3.13 的绝对路径。首次构建会在 apps/agent/dist/venv 下安装[固定版本的打包工具](apps/agent/requirements-build.txt)，需要联网。安装副本已包含解释器。从 `apps/desktop/release/Remna-0.1.0-arm64.dmg` 中将 Remna 拖到「应用程序」。应用使用本机临时签名，未做 Developer ID 签名和 Apple 公证，仅用于自测。构建会覆盖相同版本的镜像。

可指定从 DMG 复制出的应用来做回归，以下命令假设已拖入「应用程序」。测试使用临时资料库、模拟钥匙串、本机 HTTP 服务和合成音轨。

```sh
REMNA_PACKAGED=/Applications/Remna.app/Contents/MacOS/Remna pnpm exec playwright test
```

将 `REMNA_REAL_TIME=1` 加到上述命令前，可让导入卡片的回归用例等待一分钟实际到期。默认通过推进界面时钟快速检查队列。

## 使用本地卡片

默认进入「今日复习」，有待复习卡片时直接显示第一张。空库可用侧栏顶部的「AI 制卡」导入笔记，或点击「创建第一个分类」，再点「新建卡片」填写正面和背面。点击列表中的问题开始浏览，右上角可编辑卡片。选择分类后点击顶部铅笔可以重命名或删除，非空分类需要先指定接收分类。

数据库默认位于 macOS 用户应用支持目录中的 Remna/remna.sqlite。开发和本机打包版本使用同一资料库，端到端测试使用临时目录。

点击「查看背面」或卡片右下角的纸角即可翻面，也可以按住纸角向左上方拖动。开启系统的「减少动态效果」后直接显示背面。

「今日复习」包含到期卡与新卡。「自由加练」可随时开始，每轮至多 5 张。两种模式都在翻面后选择「重来、困难、良好、简单」之一，保存后自动换卡。只有今日复习会调整下次复习时间，加练只记录本次熟练度和可选批改。直接浏览时可用左右箭头换卡，无需评级。

## 文字批改

卡片正面始终可以输入回答。点击「AI 批改」时，若尚未配置文本模型，可按提示进入设置，已输入的回答会保留。也可直接点「查看背面」对照自己的回答和参考答案，不向模型提交。

在侧栏「模型设置」的文本页填写 OpenAI 兼容 API 基地址（通常以 /v1 结尾）、模型名称和密钥，测试连接并保存。明确点击「AI 批改」后，主进程才会把问题、当前背面和用户回答提交给所选服务。批改失败可重试或直接翻面。

在「模型设置 → 语音」单独配置兼容 /audio/transcriptions 的服务和模型。也可直接从回答框的「语音输入」进入语音设置。只配置语音服务即可录音。结束录音会向该服务发送 WebM，转写完成后可编辑文字，翻面自评或提交给已配置的文本模型批改。

## 导入制卡

侧栏「AI 制卡」支持 Markdown、TXT、带文本层的 PDF 和粘贴文本。导入时先在本机保存提取的文字。首次导入可直接点击「配置文本模型」，保存后会回到当前资料。选择目标分类或采用 AI 建议，点击「生成卡片」。按段生成时模型可查询分类和匹配的题目摘要。失败后重新打开资料可以继续。核对引用、修改问题和背面、勾选后确认入库。

「备份与恢复」可导出 .remna 文件，包含提取的资料原文、草稿、分类、卡片和学习记录。文件未加密，模型设置需在目标机器单独配置。恢复会替换本地学习数据，恢复前副本写在应用数据目录。
