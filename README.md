# JinChanAI（金蝉AI平台）

基于 [DeepSeek Superagent 原型](https://github.com/deepseek-ai/dsh-superagent-prototype) 的定制项目，运行在 DeepSeek Harness 上。保留上游原型代码及 MIT 许可，并加入：

- 金蝉AI品牌界面、功能区导航，以及通用助手和文案创作的独立对话。
- 独立的「金蝉AI插件」功能目录、深浅色和移动布局适配。
- 飞书机器人接入与一次性、每日、每周提醒。
- Harness `0.2.3-alpha.3` 的接口适配，需要 Node.js 24.22.3+（24.x）或 26.13.1+。

界面插件位于 [`plugins/`](plugins/)，交互原型位于 [`prototypes/jinchan-workbench/`](prototypes/jinchan-workbench/)。功能区的安装与数据说明见 [插件文档](plugins/jinchan-workbench/README.md)。模型凭据、飞书凭据、聊天记录及部署备份由运行环境单独保存，不随代码分发。

本机界面分为金蝉AI用户端（3082）和 Harness 原生管理端（3083），共用一个后端进程与机器人连接。使用 `dsh-superagent open-admin` 打开带认证的管理入口。当前两端均为本机 owner 访问，员工身份和数据权限需在业务接入时另行实现。

## Upstream prototype

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Feishu reminders (Jinchan deployment)

本地金蝉AI部署增加了飞书提醒：在机器人所在群里 @ 它，或在私聊里发送“30 分钟后提醒我开会”“每天上午 9 点提醒我查看待办”“每周一上午 9 点提醒我写周报”。支持“查询我的提醒”和“取消开会提醒”（重名时指定确认消息中的编号）。每天、每周按北京时间运行；具体日期的时间由助手转换成含时区的时间戳。

提醒绑定发起人和原会话，确认消息回复原消息，到点提醒作为当前群或私聊的新消息发送。任务与待发消息存入现有 `orchestrator.sqlite`；重复创建请求会复用原任务，发送失败使用同一幂等键重试。服务停机、Mac 睡眠或暂停期间无法准点发送，恢复后补发一次，周期任务不会逐条补发所有错过的次数。取消会撤回尚未发送的队列项，已发出或正在发送的消息无法收回。它只发送已约定的提醒文字，不执行定时研究或生成报告。提醒通过飞书查询和取消，与网页原生“自动化任务”的会话任务独立。

## Development

金蝉AI的飞书/企业微信语音周报插件位于 [plugins/jinchan-daily-report](plugins/jinchan-daily-report/README.md)：支持整份周报确认入库、按员工授权查询及消息重试。启用独占周报模式后，飞书消息由该插件处理，配置和使用说明见插件文档。

首次运行检查前，安装项目和周报插件各自锁定的依赖：

```sh
pnpm install --frozen-lockfile
pnpm --dir plugins/jinchan-daily-report install --frozen-lockfile --ignore-scripts
pnpm check
```

`pnpm check` runs the typecheck, the tests and the build. The weekly-report tests use synthetic data and silence fixtures; they do not require production credentials or send platform messages.

## License

[MIT](LICENSE)
