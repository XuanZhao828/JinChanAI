# 金蝉AI功能区

替换当前 DSH Web 的左侧导航，保留原生对话、模型选择、流式回复和管理页面。适配 DSH `0.2.3-alpha.3`。

- “我的功能”提供通用助手、文案创作；各自使用独立 Agent preset 和专属工作区。
- 新对话输入框上方的工作区和预设选择器隐藏，统一通过左侧功能区切换。
- 最近对话只列出当前功能的会话，支持标题搜索、继续历史对话、新建对话与空白草稿复用。
- “管理入口”保留 Superagent、原插件管理、原工作区及系统设置。
- “金蝉AI插件”是独立的管理目录，列出已接入的业务功能，支持搜索和进入对应对话；与框架的“插件管理”并列。
- 功能会话沿用平台已有模型配置。两个内置 preset 只包含提示词、时间上下文和上下文压缩，不装入编程执行工具。

## 安装和回退

这是本地插件，不修改全局 DSH 安装包。完成项目的 `SETUP.md` 配置后，在项目根目录运行以下命令。`DSH_HOME` 必须与现有服务一致；下例使用专用部署目录：

```sh
export DSH_HOME="$HOME/.dsh-superagent"
dsh plugin --profile superagent add "link:$PWD/plugins/jinchan-brand"
dsh plugin --profile superagent add "link:$PWD/plugins/jinchan-workbench"
./scripts/dsh-superagent restart
```

打开启动日志中打印的认证链接。若本机已安装 `dsh-superagent` 快捷命令，也可运行 `dsh-superagent open`。

从此 profile 移除 `jinchan-workbench` bundle 后重启，即可恢复原导航。会话记录和功能工作区不会被删除。`jinchan-brand` 负责平台名称与空白 favicon，继续保留即可。

## 数据与边界

`index.js` 通过工作区注册服务按目录创建或复用两个稳定的工作区：

```text
$DSH_HOME/state/jinchan-workbench/general
$DSH_HOME/state/jinchan-workbench/writing
```

聊天内容、标题和模型信息仍由 DSH 持久化到它自己的 sessions 目录。功能归属由专属目录和持久化的 preset 共同确定；浏览器 `jinchan.workbench.navigation.v1` 只记录当前功能及最近打开的会话 ID，清除后不丢聊天记录。归档记录仍可从原工作区管理访问。

功能目录通过 DSH connection 的 `/api/jinchan/functions` 路由提供，由网关验证本机 owner 身份。没有新增匿名聊天接口，也没有第二份聊天数据库。

金蝉目录直接使用这个服务端功能列表。原生插件页中，`jinchan-brand` 与 `jinchan-workbench` 的包卡片通过其 `data-plugin-package` 属性隐藏，避免与业务目录重复；Host 的安装清单、插件装载和高级配置保持完整。这是页面分区，并非卸载运行依赖。

这一阶段落地功能导航和真实对话，尚未提供面向用户的插件安装市场、知识库检索或多人账号隔离。原来的插件管理是平台配置入口。后续新增功能需在服务端目录中注册能力与 preset，再接入安装状态；不能仅增加一个前端标签。
