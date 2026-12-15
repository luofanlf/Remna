# Remna

Remna 是一款面向技术面试与编程自学的 macOS 双面卡片应用。用户导入自己的笔记，确认 AI 生成的卡片，用语音或文字回忆答案，再根据批改反馈选择下次复习时间。

**当前阶段**　MVP 设计与开发准备。仓库中的文档描述目标行为，应用尚待实现。

## 开发文档

- [产品范围、界面与验收场景](docs/product.md)
- [技术选型、进程边界与数据模型](docs/architecture.md)
- [自研 Agent、制卡与批改协议](docs/agent.md)

第一版采用 Electron、React 和 TypeScript，本地保存资料与学习记录。用户自行配置模型服务，Remna 的自研 Agent 负责按需调用学习工具。FSRS 负责计算复习间隔，最终评级由用户选择。
