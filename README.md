<p align="right">
  <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams turns one DeepSeek Harness session into a coordinated multi-agent team">
</p>

<p align="center">
  <a href="https://github.com/yuanhuat/dsh-agent-teams/releases/latest"><img src="https://img.shields.io/github/v/release/yuanhuat/dsh-agent-teams" alt="GitHub Release"></a>
</p>

## AgentTeams · Project teams for DeepSeek Harness

**[Install the AgentTeams Skill](#agentteams-skill)** · [Read the skill](https://github.com/yuanhuat/dsh-agent-teams/blob/main/skills/agentteams/SKILL.md) · [Install the plugin](#install)

Describe a goal. The captain maps dependencies and assigns research, code reading, implementation, tests, independent review and delivery. Inspect roles and permissions in the Web panel before work starts.

The **plugin** supplies the scheduler, approval flow and messaging tools. The **skill** teaches the captain how to use them. Use DSH members or opt into native Codex CLI workers on a configured Linux host.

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

## AgentTeams Skill

First [install the plugin](#install) in your active DSH profile. From the **target project's root**, run the following or save the [single skill file](https://github.com/yuanhuat/dsh-agent-teams/blob/main/skills/agentteams/SKILL.md) as `.dsh/skills/agentteams/SKILL.md`. Installing the plugin does not install this skill in other workspaces. You do not need the maintainer skills.

```sh
(
  set -eu
  dest=.dsh/skills/agentteams
  mkdir -p .dsh/skills
  mkdir "$dest"
  curl -fsSL https://raw.githubusercontent.com/yuanhuat/dsh-agent-teams/main/skills/agentteams/SKILL.md -o "$dest/SKILL.md"
)
```

An existing skill directory stops the command instead of overwriting it. For user-wide installation use `$DSH_HOME/skills/agentteams/` (default `~/.dsh/skills/agentteams/`). The URL tracks main; replace main with a reviewed full commit containing the skill to pin it. Inspect the text, open a fresh DSH session in that project and send:

```text
/agentteams Compare the API docs to this project. Run a docs reader and code reader in parallel, then have a separate verifier reconcile them. Read only; stage the plan for my review.
```

For a larger project, [configure Codex CLI workers, models and ceilings](./docs/codex-members.md) first:

```text
/agentteams Plan this whole project through delivery. Use only Codex CLI, at most four workers concurrently.
Use Luna High for research, Astra High for implementation and test authoring, and Sol High for independent validation, audit and integration.
The captain only coordinates and receives reports. Show dependencies, permissions and missing capabilities; wait for approval.
```

**Two entry points:** `/agentteams` invokes the skill. The plugin's native `/agent-teams` command works without it. If your client does not support skill gestures, ask “Load the agentteams skill and use the AgentTeams plugin to plan …”. A role does not grant network, Git or device access; native CLI built-in web search is disabled by default.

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
| [Plugin development](https://github.com/yuanhuat/dsh-agent-teams/blob/main/docs/developing-dsh-plugins.md) | Maintainer guide, separate from the user-facing AgentTeams Skill above. |

```sh
pnpm install && pnpm build && pnpm verify
```

## License

[MIT](./LICENSE)
