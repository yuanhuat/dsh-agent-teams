# Native Codex CLI members / 原生 Codex CLI 队员

AgentTeams can dispatch tasks directly to a local Codex CLI, with no intermediate DSH model turn. DSH remains the default for existing teams. Install this GitHub fork rather than the upstream npm package to use this feature.

本分支可以让队长继续使用 DSH，由 AgentTeams 调度器直接调用 Codex CLI 执行指定队员的任务，不额外调用 DSH 模型中转。默认关闭；本改动未发布到上游 npm。

## Configuration / 配置

Add the following under the existing AgentTeams plugin config. Use real, dedicated workspace paths allowed by your host policy. Omit writableWorkspaces for read-only use. Do not put tokens in this config.

以下字段放在插件现有配置下。模型名按本机 Codex 提供方填写，不依赖 DSH 模型目录。写入白名单使用独立工作区的真实绝对路径，不支持通配符；只读时省略 writableWorkspaces。

~~~yaml
codex:
  enabled: true
  executable: /usr/bin/codex
  models: [gpt-6.3-astra, gpt-6.2-sol]
  efforts: [high]
  maxConcurrency: 2
  timeoutMs: 900000
  writableWorkspaces: [/srv/projects/example]
profiles:
  native-example:
    members:
      - name: builder
        backend: codex
        model: gpt-6.3-astra
        reasoning_effort: high
        sandbox: workspace-write
      - name: checker
        backend: codex
        model: gpt-6.2-sol
        reasoning_effort: high
        sandbox: read-only
    tasks:
      - { id: change, subject: 'Implement the requested change', assignee: builder }
      - { id: check, subject: 'Inspect the implementation and report risks', assignee: checker, dependencies: [change] }
~~~

Choose the native-example profile with approval=required. Alternatively set backend, model, reasoning_effort and sandbox on a plan member or add_member. Do not specify a DSH provider, fallback or tool policy for a CLI member. Mixed rosters are supported. Defaults: first allowed model, first allowed effort (or high), read-only, two processes per plugin instance, 15 minutes per invocation.

创建时选择 native-example 并设置 approval=required，也可在创建计划或增员时指定上述参数。Web 计划编辑器允许切换队员后端。Codex 不接受 DSH 的工具策略、回退模型或其他模型提供方；同一团队可混用两种队员。

## Approval and recovery / 审批与恢复

- Only explicit Web approval of the current plan grants writes. Neither automatic nor model-issued approval grants them. Assign each write task to a named writer. Unassigned tasks never grant writes. New, amended or automatically generated repair tasks wait for separate approval in the running panel. Requirements, verification and review always stay read-only. The write grant covers the workspace, not just contract paths. Quality checks still apply to reported changes.
- Each turn uses an ephemeral CLI process with a task snapshot, direct dependencies and guidance. The host validates a JSON result with the same quality gates as DSH. Exit code zero alone cannot complete a task. Guidance queued during execution is handled before final settlement; failed continuations retain unread guidance for explicit resume. No idle chat, transcript navigation, DSH context compaction or hot model switching for CLI members.
- Pause, reassignment and archive stop the process group. Edits already made are **not rolled back**. Check the workspace before resuming interrupted work. Repeat removal of the same member after interrupted removal. Use task dependencies to prevent concurrent edits to shared files.

写入需要 Web 人工审批当前计划。新增、修改、返修任务需要重新授权。需求、验证和复审始终只读。工作区写权限不是路径级白名单，任务范围另由质量门禁核对。每轮通过任务快照续接，不假装是常驻 DSH 会话。执行中收到的指令在下一轮交付；失败时保留未读指令和原任务尝试。暂停或重派不撤销已有的文件修改，恢复前请检查工作区。

## Isolation and limits / 隔离与限制

Linux only. Requires user, mount and PID namespaces, /usr/bin/bwrap, Python 3.11+ at /usr/bin/python3 and a trusted Codex CLI with managed filesystem deny_read support (tested with 0.178.0). Authenticate on the host using file login or a supported HTTP provider in ~/.codex/config.toml. The CLI uses host networking to contact its provider. Its tool subprocesses run under the Codex sandbox. The runner uses an ephemeral login copy, masks team state, .git, .dsh, .codex and other sensitive roots, and rejects hard-linked regular files, special files and nested mounts. It checks private config denial before starting work. Environment credentials, hooks, arbitrary login helpers, MCP and project trust are not inherited. Authentication refreshes are not written back.

Use a trusted dedicated checkout, without secrets, sockets or concurrent external filesystem mutations. Git history is not mounted; include necessary context in the assignment. A whole-workspace scan may be expensive and package-manager hardlinks may be rejected. Isolation or provider failures never fall back to unrestricted execution. Treat project contents and worker replies as potentially sensitive.

首版仅支持 Linux，需要 Bubblewrap、Python 3.11+ 和支持托管文件读取限制的 Codex CLI。请使用无凭据的独立检出目录。不会挂载 Git 历史或继承宿主环境里的登录令牌。遇到硬链接、嵌套挂载或不支持的认证方式时拒绝运行。隔离失败不会降级到无限制执行。登录刷新需在宿主完成。

## Verification / 开发验证

~~~bash
pnpm build
node --test scripts/codex-*.test.mjs
pnpm verify
# Optional: disposable workspace, real model quota and existing CLI login.
AGENT_TEAMS_LIVE_CODEX=1 AGENT_TEAMS_TEST_READER=gpt-6.2-sol AGENT_TEAMS_TEST_MODEL=gpt-6.3-astra node --test scripts/codex-backend.test.mjs
~~~
