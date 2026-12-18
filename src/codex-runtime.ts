/** Native CLI execution. Only this host side holds the task attempt capability. */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { TeamMember, TeamState, TeamTask, TeamMessage } from './types.ts'
import { acknowledgeMailbox, isMemberAdmitted, readTeam, withTeamLock, writeTeam } from './state.ts'
import { readCurrentMailboxLocked } from './mailbox.ts'
import { runCodex } from './codex-runner.ts'

export interface CodexConfig {
  enabled?: boolean
  executable?: string
  models?: string[]
  efforts?: string[]
  writableWorkspaces?: string[]
  timeoutMs?: number
  maxConcurrency?: number
}

type RouteInput = {
  backend?: string; sandbox?: string; model?: string; reasoningEffort?: string
  toolPolicy?: string; provider?: string; fallback?: unknown
}

export function codexRoute(config: CodexConfig | undefined, input: RouteInput, workspace: string) {
  if (input.backend !== 'codex') {
    if (input.backend && input.backend !== 'dsh') throw new Error('Unknown member backend')
    if (input.sandbox) throw new Error('sandbox requires backend=codex')
    return undefined
  }
  if (!config?.enabled) throw new Error('Codex CLI members are disabled by the plugin owner')
  if (input.toolPolicy || input.fallback || (input.provider && input.provider !== 'codex')) {
    throw new Error('Codex does not support Harness tool policies, provider overrides or fallback')
  }
  const model = input.model?.trim() || config.models?.[0]
  const effort = input.reasoningEffort?.trim() || config.efforts?.[0] || 'high'
  const sandbox = input.sandbox || 'read-only'
  if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) || !config.models?.includes(model)) throw new Error('Codex model not permitted by owner')
  if (!/^[a-z0-9_-]+$/.test(effort) || !(config.efforts?.length ? config.efforts : ['high']).includes(effort)) throw new Error('Codex reasoning effort not permitted by owner')
  if (sandbox !== 'read-only' && sandbox !== 'workspace-write') throw new Error('Unsupported Codex sandbox')
  if (sandbox === 'workspace-write' && !config.writableWorkspaces?.some(p => isAbsolute(p) && p === realpathSync(workspace))) {
    throw new Error('Codex writes require an exact owner-approved workspace')
  }
  if (config.executable && !isAbsolute(config.executable)) throw new Error('Codex executable must be an absolute path')
  return { backend: 'codex' as const, provider: 'codex', model, reasoningEffort: effort, sandbox: sandbox as NonNullable<TeamMember['sandbox']>, fallback: undefined }
}

// Approval is bound to the exact assignment, not the mutable member name alone.
export function codexContract(task: TeamTask) {
  const { id, subject, description, assignee, dependencies, kind, round, objective, acceptance, verify, inScope, outOfScope,
    deliverables, nonGoals, reviewedTaskId, sourceTaskId, findingSourceTaskIds } = task
  return { id, subject, description, assignee, dependencies, kind, round, objective, acceptance, verify, inScope, outOfScope,
    deliverables, nonGoals, reviewedTaskId, sourceTaskId, findingSourceTaskIds }
}

/** Bind the UI click to the exact persisted plan, including who can write. */
export function planFingerprint(team: TeamState): string {
  return createHash('sha256').update(JSON.stringify(team)).digest('hex')
}

export function writeGrant(task: TeamTask): string {
  return createHash('sha256').update(JSON.stringify(codexContract(task))).digest('hex')
}

function writable(member: TeamMember, task: TeamTask): boolean {
  return member.backend === 'codex' && member.sandbox === 'workspace-write'
    && !['verification', 'requirements', 'review'].includes(task.kind ?? 'work')
}

export function needsWriteApproval(member: TeamMember, task: TeamTask): boolean {
  return writable(member, task) && (member.name !== task.assignee || !member.codexWriteGrants?.includes(writeGrant(task)))
}

export function effectiveSandbox(member: TeamMember, task: TeamTask): NonNullable<TeamMember['sandbox']> {
  if (!writable(member, task)) return 'read-only'
  if (needsWriteApproval(member, task)) throw new Error('Codex task has no matching Web write approval')
  return 'workspace-write'
}

function promptFor(team: TeamState, member: TeamMember, task: TeamTask, mail: TeamMessage[], instructions?: string): string {
  const related = new Set([...task.dependencies, ...(task.findingSourceTaskIds ?? []), task.reviewedTaskId, task.sourceTaskId])
  const dependencies = team.tasks.filter(t => related.has(t.id)).map(t => ({
    id: t.id, subject: t.subject, status: t.status, output: t.output?.slice(0, 2000), findings: t.findings, changedPaths: t.changedPaths,
  }))
  return [
    'You are one AgentTeams worker. Work only on this assignment in the current workspace. Do not access team state, credentials or unrelated paths.',
    'Do not call AgentTeams tools. The host submits your result. Return only a single JSON object, no markdown.',
    'Required: status (completed or failed), output (nonempty summary). Never include secrets.',
    'For review/requirements include verdict (pass, needs_revision or reject); negative verdicts require failed status and findings [{id,severity:low|medium|high|blocker,problem,requiredFix,file?,line?}].',
    'For other quality tasks include acceptanceResults [{criterion,status:passed|failed,evidence}], commandsRun [{command,status:passed|failed,exitCode,evidence}], changedPaths [workspace-relative paths]. Match exact contract order. Only claim observed results.',
    'Guidance supersedes earlier instructions within the approved scope. If continuing, inspect current work first and avoid repeating writes.',
    JSON.stringify({ role: member.role, worker: member.name, instructions, protocol: team.profile?.protocol,
      memberInstructions: member.executionPrompt, goal: team.description, assignment: codexContract(task), dependencies,
      handoff: task.handoffProgress?.text, previous: task.output?.slice(0, 8000), guidance: mail.map(m => ({ from: m.from, content: m.content })) }),
  ].join('\n')
}

type Job = { controller: AbortController; done: Promise<void> }
const jobs = new Map<string, Job>()
function key(team: Pick<TeamState,'captainSessionId' | 'id'>, member: TeamMember) {
  return JSON.stringify([team.captainSessionId, team.id, member.name])
}
export function codexRunning(team: TeamState, member: TeamMember) { return jobs.has(key(team, member)) }
export function codexActivity(member: TeamMember) { return member.status === 'working' ? 'working' : 'idle' }
export async function stopCodexMember(team: Pick<TeamState,'captainSessionId' | 'id'>, member: TeamMember): Promise<void> {
  if (member.backend !== 'codex') return
  const job = jobs.get(key(team, member))
  job?.controller.abort()
  await job?.done
}

type Dispatch = {
  workspace: string; root: string; team: TeamState; member: TeamMember; attempt: string; instructions?: string
  summary: (result: string) => string
  finish: (team: TeamState, member: TeamMember, task: TeamTask, result: string | undefined, error?: string) => Promise<void>
  suspended: (team: TeamState, member: TeamMember, task: TeamTask) => Promise<void>
  settled: () => Promise<void>
}

/** One bounded queue per plugin instance, not per team. Never wait for a CLI under the team lock. */
export function installCodex(ctx: Context, config?: CodexConfig, execute = runCodex) {
  const owned = new Set<Job>()
  const pending: Array<() => void> = []
  const limit = config?.maxConcurrency ?? 2
  let busy = 0
  let closed = false
  if (config?.enabled && (!Number.isSafeInteger(limit) || limit < 1 || limit > 32)) throw new Error('Invalid codex.maxConcurrency')
  const pump = () => { while (busy < limit && pending.length) pending.shift()!() }
  if (config?.enabled) ctx.effect(() => async () => {
    closed = true
    for (const job of owned) job.controller.abort()
    await Promise.all([...owned].map(job => job.done))
  }, 'agent-teams: Codex workers')

  async function perform(d: Dispatch, signal: AbortSignal) {
    const { root, workspace, attempt } = d
    const locked = async <T>(fn: (team: TeamState, member: TeamMember, task: TeamTask) => Promise<T>) =>
      withTeamLock('team:' + root + ':' + d.team.id, async () => {
        const team = await readTeam(root, d.team.id)
        if (!team || team.createdAt !== d.team.createdAt || team.captainSessionId !== d.team.captainSessionId || signal.aborted) return
        const member = team.members.find(m => m.name === d.member.name && m.backend === 'codex')
        const task = team.tasks.find(t => t.attemptId === attempt && t.assignee === member?.name)
        if (!member || member.stopping || member.status === 'removed' || !isMemberAdmitted(team, member.name)
          || !task || task.reassigning || !['claimed','in_progress'].includes(task.status)) return
        return fn(team, member, task)
      })
    try {
      for (let turn = 0; ; turn++) {
        if (turn >= 8) throw new Error('Codex guidance limit exceeded')
        const next = await locked(async (team, member, task) => {
          const route = codexRoute(config, member, workspace)
          if (!route) throw new Error('Invalid Codex route')
          const sandbox = effectiveSandbox(member, task)
          const mail = await readCurrentMailboxLocked(root, team, member.name)
          task.status = 'in_progress'
          task.updatedAt = Date.now()
          member.status = 'working'
          delete member.lastError
          await writeTeam(root, team)
          return { signature: writeGrant(task), model: route.model, effort: route.reasoningEffort, sandbox, mail,
            prompt: promptFor(team, member, task, mail, d.instructions) }
        })
        if (!next || signal.aborted) return
        const { mail, signature, ...args } = next
        const result = await execute({ ...args, workspace, stateRoot: root, signal,
          executable: config?.executable || '/usr/bin/codex', timeoutMs: config?.timeoutMs ?? 900000 })
        const again = await locked(async (team, member, task) => {
          if (writeGrant(task) !== signature || effectiveSandbox(member, task) !== args.sandbox) throw new Error('Codex contract changed during execution')
          const received = mail.map(m => m.id)
          const pending = await readCurrentMailboxLocked(root, team, member.name)
          if (pending.some(m => !received.includes(m.id))) {
            // Until terminal validation succeeds the next snapshot must carry
            // every instruction, including those from earlier CLI turns.
            task.output = d.summary(result).slice(0, 8000)
            await writeTeam(root, team)
            return true
          }
          await d.finish(team, member, task, result)
          await acknowledgeMailbox(root, team.id, member.name, received)
          return false
        })
        if (!again) return
      }
    } catch (error) {
      // Arbitrary CLI output, environment and invocation details never enter errors.
      const reason = error instanceof Error && /^Codex [a-zA-Z0-9 ._-]{1,100}$/.test(error.message)
        ? error.message : 'Codex execution or result validation failed'
      await locked(async (team, member, task) => {
        if ((await readCurrentMailboxLocked(root, team, member.name)).length) {
          // Never close an attempt with pending guidance: preserve the mailbox
          // and the exact attempt for an explicit resume, admitting live peers.
          member.status = 'idle'
          member.lastError = reason
          const current = team.runtimeControl
          if (!current) throw new Error('Missing Codex runtime owner')
          team.runtimeControl = {
            status: 'partial', revision: current.revision + 1, epoch: current.epoch,
            ownerId: current.ownerId, updatedAt: Date.now(),
            activeMemberNames: team.members.filter(m => m.name !== member.name && m.status === 'working').map(m => m.name),
            error: 'Codex guidance pending; resume the team to continue',
          }
          await writeTeam(root, team)
          await d.suspended(team, member, task)
        } else await d.finish(team, member, task, undefined, reason)
      })
    }
  }

  return (d: Dispatch): boolean => {
    const id = key(d.team, d.member)
    if (closed || !config?.enabled || jobs.has(id)) return false
    const controller = new AbortController()
    const job: Job = { controller, done: Promise.resolve() }
    jobs.set(id, job)
    owned.add(job)
    job.done = new Promise<void>(resolve => {
      const launch = () => {
        busy++
        controller.signal.removeEventListener('abort', cancel)
        void perform(d, controller.signal).catch(() => ctx.logger.warn('agent-teams: Codex persistence failed; inspect current attempt'))
          .finally(() => { busy--; resolve(); pump() })
      }
      function cancel() {
        const index = pending.indexOf(launch)
        if (index >= 0) pending.splice(index, 1)
        resolve()
      }
      controller.signal.addEventListener('abort', cancel, { once: true })
      pending.push(launch)
      pump()
    }).finally(() => {
      jobs.delete(id)
      owned.delete(job)
      if (!closed && !controller.signal.aborted) void d.settled().catch(() => ctx.logger.warn('agent-teams: Codex follow-up failed'))
    })
    return true
  }
}
