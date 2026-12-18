<p align="right">
  <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams turns one DeepSeek Harness session into a coordinated multi-agent team">
</p>

<p align="center">
  <a href="https://github.com/yuanhuat/dsh-agent-teams/releases/latest"><img src="https://img.shields.io/github/v/release/yuanhuat/dsh-agent-teams" alt="GitHub Release"></a>
</p>

## One prompt, a coordinated team

`dsh-agent-teams` turns your current DeepSeek Harness session into a captain that splits a goal into dependent tasks, assigns specialized sub-agents, and coordinates them into one consolidated result.

Compared with built-in sub-agents, it adds:

- **Plan before running** — drafts the roster and task dependency graph first; nothing spawns until you click **Approve & Run**.
- **Dependency scheduling & direct mailbox** — ready tasks dispatch automatically once prerequisites finish, and teammates message each other directly without captain relays.
- **Mixed models & live workspace UI** — assign different providers/models per role and track members, task dependencies, and completed archives in a native tab.

## Install

**[AgentTeams v0.1.37](https://github.com/yuanhuat/dsh-agent-teams/releases/tag/v0.1.37)** is a GitHub release of this fork, not an upstream npm release. The recommended DeepSeek Harness host is 0.2.2-rc.5. Native Codex members are opt-in; see [setup and prerequisites](./docs/codex-members.md).

### Desktop app

Enter `github:yuanhuat/dsh-agent-teams#v0.1.37` in **Plugins → Add plugin**. To pin a commit, replace the tag with the release's full 40-character commit SHA.

### CLI / Web

Resolve the release tag to its full commit and update the web profile (replace web if needed):

```sh
sha=$(git ls-remote https://github.com/yuanhuat/dsh-agent-teams.git refs/tags/v0.1.37 | cut -f1)
[ "${#sha}" -eq 40 ] && dsh plugin --profile web add "github:yuanhuat/dsh-agent-teams#$sha"
```

**Restart that profile's DSH process and refresh the browser.** Git updates on DSH 0.2.2-rc.5 require full commit pins for both the installed and target specs of the same repository. Neither a branch nor a tag tracks updates automatically. Creating a GitHub release does not refresh an existing installation.

## First run

Start a team with `/agent-teams` (or plain natural language like *"Use AgentTeams to ..."*; pass `--profile <name>` to use a configured template):

```text
/agent-teams review commits after v0.5.3 from performance, security, and product angles, then write one summary
```

1. **Review the draft** — by default, the captain stages the roster and task DAG and pauses without spawning sub-agents.
2. **Approve & Run** — edit member models or tasks in the panel (or return to chat to revise), then click **Approve & Run** (or confirm in CLI) to start scheduling.
3. **Track live** — click **View team** in the chat header or reply card to open **Team collaboration** on the right. Select **Team console** at the top of the panel to browse other workspaces and archived teams. Closing the tab keeps the team running.

<p align="center">
  <img src="./assets/readme/showcase.png" width="100%" alt="AgentTeams Porcelain Mist Glass UI showcase: chat card, pre-run plan approval, live Team collaboration workspace with Hero KPI & blueprint DAG, Deep Frost Slate dark mode, and mid-flight model switching">
</p>

## Configuration

**Task handoffs** include the current contract, direct predecessors and required evidence. Members can request scoped history; the Web inspector reports per-event character counts. [Configuration and upgrade notes](./docs/task-context.md)

**Scoped limits**: owners configure instance and workspace defaults and ceilings. Staged teams can override roster size, Codex concurrency, timeout and turns. Each CLI member can override its timeout. [Configuration and migration](./docs/codex-members.md#scoped-limits).

**Native Codex CLI members (this GitHub fork)** — [setup, approval and Linux requirements](./docs/codex-members.md). Opt-in; the default backend remains DSH.

Works out of the box. Override defaults under `agent-teams` in your profile's `cordis.patch.yml`:

| Field | Default | Notes |
| --- | --- | --- |
| `stateDir` | `.agent-teams` | Team state directory under the workspace |
| `memberProvider` | `spawn` | Sub-agent runtime backend (`spawn` / `fork`), **not** the LLM provider |
| `memberModel` / `memberLlmProvider` | Captain's route | Optional default model override (and its LLM provider) for members |
| `memberMaxDepth` | `0` | Nested delegation levels per member; `>= 1` also requires host `subagent.maxDepth >= 2` |
| `maxMembers` | `8` | Maximum members per team |
| `slashCommand` | `true` | Set `false` to disable `/agent-teams` and keep natural-language triggers only |

For `toolPolicies`, `fallback`, `executionPrompt`, named multi-role `profiles`, and quality gates, see [docs/usage.md](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/usage.md).

## Limits

- One captain leads one active team at a time.
- State is file-backed inside one DSH process; concurrent processes editing the same team are not coordinated.
- The panel displays persisted disk state as-is; if a model finishes work without updating its task status, the captain reconciles via `agent_teams_status`.

## Documentation & development

| Guide | Covers |
| --- | --- |
| [Usage guide](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/usage.md) | Architecture, 14 tools, state machine, `toolPolicies`, named `profiles`, Web UI, and quality gates |
| [Maintenance & release](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/maintenance-workflow.md) | Source installation, Alpha testing, compatibility policy, and older hosts |
| [Verification guide](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/verification-guide.md) | Offline, composition, real e2e, and GUI verification |
| [Plugin development & Skill](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/developing-dsh-plugins.md) | DSH plugin guide; install the skill with `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` |

```sh
pnpm install && pnpm build && pnpm verify
```

## License

[MIT](./LICENSE)
