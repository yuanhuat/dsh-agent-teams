<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams 把一个 DeepSeek Harness 会话变成可协作的多智能体团队">
</p>

<p align="center">
  <a href="https://github.com/yuanhuat/dsh-agent-teams/releases/latest"><img src="https://img.shields.io/github/v/release/yuanhuat/dsh-agent-teams" alt="GitHub Release"></a>
</p>

## AgentTeams · DeepSeek Harness 多智能体团队编排

**[安装 AgentTeams Skill](#agentteams-skill)** · [查看技能原文](https://github.com/yuanhuat/dsh-agent-teams/blob/main/skills/agentteams/SKILL.md) · [插件安装](#安装)

用一句话让队长读懂项目、拆分依赖，安排文档研究、源码分析、开发、测试、独立审计和交付。队长负责调度和接收汇报，队员各自执行；你在 Web 面板确认分工和权限后再启动。

**插件**提供真实的任务调度、审批和消息工具；**Skill** 教队长如何调用这些工具。可使用 DSH 队员，或在已授权的 Linux 环境使用原生 Codex CLI。

相比 DSH 自带子 Agent，它多了 3 件事：

- **先审后跑**：默认先生成成员阵容和任务依赖图，点 **确认并启动团队** 后才创建子会话并派工。
- **依赖自动调度与成员直连**：前置任务一完成自动解锁下一步，成员之间可直接互发消息，不用事事绕队长中转。
- **异构模型与原生实时面板**：按角色分配不同模型，在原生「团队协作」标签页实时看进度、依赖图与历史归档。

## 安装

**[AgentTeams v0.1.37](https://github.com/yuanhuat/dsh-agent-teams/releases/tag/v0.1.37)** 是本仓库的 GitHub 发行版，不是上游 npm 包。推荐使用 DeepSeek Harness 0.2.2-rc.5。原生 Codex 队员默认关闭，启用条件与配置见[使用说明](./docs/codex-members.md)。

### 桌面端

在「插件 → 添加插件」输入 `github:yuanhuat/dsh-agent-teams#v0.1.37`。若要固定到具体提交，请把标签替换为发行页对应的完整 40 位提交号。

### CLI / Web

以下命令将发布标签解析为完整提交号，并更新 web 配置。请按需替换配置名称。

```sh
sha=$(git ls-remote https://github.com/yuanhuat/dsh-agent-teams.git refs/tags/v0.1.37 | cut -f1)
[ "${#sha}" -eq 40 ] && dsh plugin --profile web add "github:yuanhuat/dsh-agent-teams#$sha"
```

**安装后重启对应的 DSH 进程并刷新浏览器。** DSH 0.2.2-rc.5 的 Git 更新要求安装来源与目标均固定到同一仓库的完整提交号。只写仓库名或标签不会自动跟踪新版本；发布 GitHub Release 也不会刷新已有安装。

<a id="agentteams-skill"></a>

## 使用 AgentTeams Skill

先在当前 DSH 配置中[安装插件](#安装)。在**需要团队协作的项目根目录**执行以下命令，或手动把[单文件技能](https://github.com/yuanhuat/dsh-agent-teams/blob/main/skills/agentteams/SKILL.md)保存到 `.dsh/skills/agentteams/SKILL.md`。安装插件不会自动给其他项目安装 Skill；无需复制本仓库的维护技能。

```sh
(
  set -eu
  dest=.dsh/skills/agentteams
  mkdir -p .dsh/skills
  mkdir "$dest"
  curl -fsSL https://raw.githubusercontent.com/yuanhuat/dsh-agent-teams/main/skills/agentteams/SKILL.md -o "$dest/SKILL.md"
)
```

已有同名目录时命令会停止，避免覆盖。全局安装可改用 `$DSH_HOME/skills/agentteams/`（默认 `~/.dsh/skills/agentteams/`）。上面下载的是 main 版本；需要固定版本时把 URL 中的 main 换成已审阅且包含 Skill 的完整提交号。查看文件内容后，在 DSH 中打开项目并新建会话，发送：

```text
/agentteams 对照文档和源码审计当前项目。资料员和代码阅读员并行，独立核验员汇总。只读，先给我审核计划。
```

大型项目示例（需先[启用 Codex CLI 并配置可用模型和上限](./docs/codex-members.md)）：

```text
/agentteams 编排从需求到最终交付的完整项目。全部使用 Codex CLI，最多四人并行。
Luna High 专职查资料和读代码，Astra High 编写实现与测试，Sol High 独立核验、审计和集成。
队长只调度和接收汇报。先展示成员、任务依赖、权限和缺失能力，等我批准。
```

**两个入口不同**：`/agentteams` 是 Skill 的小写调用名；`/agent-teams` 是插件内置命令，不要求安装 Skill。若客户端不支持 Skill 斜杠调用，请发送「请加载 agentteams 技能，使用 AgentTeams 插件规划……」。角色不授予网络、Git 或设备权限；原生 CLI 的内置联网搜索默认不可用。

## 第一次使用

输入 `/agent-teams` 加上目标即可触发（也支持直接自然语言说「使用 AgentTeams …」，或通过 `--profile <名称>` 指定预设模板）：

```text
/agent-teams 审查 v0.5.3 之后的提交，分别从性能、安全和产品角度分工，最后输出一份汇总报告
```

1. **先看草案**：默认先落盘可编辑的成员阵容与任务依赖图并暂停，此时不会创建子会话或派工。
2. **确认启动**：可在面板微调模型和任务（或返回对话让队长修改），点击 **确认并启动团队**（CLI 中直接回复确认）后才正式调度。
3. **实时查看**：点聊天标题栏或回复卡片上的 **查看团队**，打开右侧「团队协作」标签页。点面板顶部的 **团队控制台** 可查看其他工作区和历史团队。关闭标签页不会停止团队。

<p align="center">
  <img src="./assets/readme/showcase.png" width="100%" alt="AgentTeams 瓷雾毛玻璃全新界面展示：对话卡片、执行前计划审查、原生「团队协作」工作台（Hero KPI、蓝图依赖图与双列成员网格）、深色模式自适应与暂停期热切换模型">
</p>

## 常用配置

**任务交接**：默认只传当前合同、直接前置和必需证据。队员可按需检索授权历史，Web 面板按次显示交接字符数。[配置与升级说明](./docs/task-context.md)

**分层配置**：管理员设置全局与工作区默认值、上限和授权；团队可在审批前调整人数、并发、超时和续接轮数，Codex 队员可单独覆盖超时。[配置示例与迁移说明](./docs/codex-members.md#scoped-limits)

**原生 Codex CLI 队员（本 GitHub 分支）**：[配置、审批与 Linux 环境要求](./docs/codex-members.md)。默认关闭，原有队员继续使用 DSH。

默认开箱即用，如需覆盖可在 profile 的 `cordis.patch.yml` 中配置 `agent-teams`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `stateDir` | `.agent-teams` | 团队状态目录名（位于工作区下） |
| `memberProvider` | `spawn` | 子 Agent 运行后端（`spawn` / `fork`），**不是** LLM provider |
| `memberModel` / `memberLlmProvider` | 沿用队长路由 | 可选：覆盖成员默认模型及其 LLM provider |
| `memberMaxDepth` | `0` | 成员相对委派层数上限；设为 `>= 1` 时还须调高宿主 `subagent.maxDepth >= 2` |
| `maxMembers` | `8` | 单个团队的成员人数上限 |
| `slashCommand` | `true` | 设为 `false` 可关闭 `/agent-teams` 入口，仅保留自然语言触发 |

`toolPolicies`、`fallback`、`executionPrompt`、命名多角色 `profiles` 与质量门禁见 [docs/usage.md](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/usage.md)。

## 已知限制

- 一个队长同一时间只能带一个活动团队。
- 状态基于本地文件并在单 DSH 进程内串行操作，不协调多进程同时修改同一团队。
- 面板如实展示磁盘持久化状态；若模型完成工作但漏调状态更新，队长会以 `agent_teams_status` 为准汇总。

## 文档与开发

| 指南 | 内容 |
| --- | --- |
| [使用指南](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/usage.md) | 架构、14 个工具、状态机、`toolPolicies`、多角色 `profiles`、Web UI 与质量门禁 |
| [维护与发布](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/maintenance-workflow.md) | 源码安装、Alpha 测试、兼容策略与旧宿主处理 |
| [验证指南](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/verification-guide.md) | 离线、组合、真实 e2e 与 GUI 验证 |
| [插件开发指南](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/developing-dsh-plugins.md) | 维护者专用的插件开发指南，不是上面的团队编排 Skill。 |

```sh
pnpm install && pnpm build && pnpm verify
```

## 许可证

[MIT](./LICENSE)
