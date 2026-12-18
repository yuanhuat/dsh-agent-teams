/** On-demand evidence from the caller's locked team snapshot. */
import { repairGates } from './context-evidence.ts'
import { createHash } from 'node:crypto'
import { isVerdictKind, reviewedTargetOf, reviewAssigneeError } from './quality-gates.ts'
import { isMemberAdmitted } from './state.ts'
import type { TeamState, TeamTask } from './types.ts'

// JSON.stringify's property lists both fix key order and exclude extra stored keys.
const columns = {
  output: [],
  findings: ['id', 'severity', 'file', 'line', 'problem', 'requiredFix', 'resolved'],
  changedPaths: [],
  acceptanceResults: ['criterion', 'status', 'evidence'],
  commandsRun: ['command', 'status', 'exitCode', 'evidence'],
  reviewedArtifacts: ['path', 'present', 'sha256', 'size', 'mtimeMs', 'unreadable', 'reason'],
}
type Field = keyof typeof columns
type Page = { sourceTaskId: string; field: Field; offset: number; chars: number; version: string }
export type ContextReads = { attempt: number; pages: Page[] }

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function address(value: Record<string, unknown>): value is Record<string, unknown> & Pick<Page, 'sourceTaskId' | 'field'> {
  return Object.hasOwn(value, 'sourceTaskId') && nonblank(value.sourceTaskId)
    && Object.hasOwn(value, 'field') && typeof value.field === 'string' && Object.hasOwn(columns, value.field)
}

/** Validate the durable history independently of the current (possibly tightened) policy. */
export function isContextReads(value: unknown): value is ContextReads {
  if (!record(value) || Object.keys(value).length !== 2 || !count(value.attempt)
    || !Array.isArray(value.pages) || !value.pages.length) return false
  const versions = new Map<string, string>()
  const offsets = new Map<string, number>()
  for (const page of value.pages) {
    if (!record(page) || Object.keys(page).length !== 5 || !address(page)
      || !count(page.offset) || !count(page.chars) || !page.chars || !count(page.offset + page.chars)
      || typeof page.version !== 'string' || !/^[a-f0-9]{64}$/u.test(page.version)) return false
    const key = JSON.stringify([page.sourceTaskId, page.field])
    const prior = versions.get(page.sourceTaskId)
    if ((prior !== undefined && prior !== page.version) || page.offset !== (offsets.get(key) ?? 0)) return false
    versions.set(page.sourceTaskId, page.version)
    offsets.set(key, page.offset + page.chars)
  }
  return true
}

function completedAncestor(tasks: Map<string, TeamTask>, task: TeamTask, source: TeamTask): boolean {
  const pending = new Set(task.dependencies)
  for (const id of pending) {
    const node = tasks.get(id)
    if (node?.status !== 'completed' || node.reassigning) continue
    if (node === source) return true
    for (const dependency of node.dependencies) pending.add(dependency)
  }
  return false
}

function boundTarget(team: TeamState, tasks: Map<string, TeamTask>, gate: TeamTask) {
  // Verification can bind through a dependency. Never substitute a dependency
  // for a missing explicit target.
  const id = gate.reviewedTaskId ?? gate.sourceTaskId
  const target = id === undefined ? reviewedTargetOf(team, gate) : tasks.get(id)
  if (!target && id === undefined && gate.reviewedAttempt === undefined) return undefined
  if (!target || target === gate || target.status !== 'completed' || target.reassigning
    || (gate.reviewedAttempt !== undefined && gate.reviewedAttempt !== (target.attempt ?? 0))) {
    throw new Error('Stale context verdict')
  }
  return target
}

function authorizeSource(team: TeamState, task: TeamTask, tasks: Map<string, TeamTask>, id: string) {
  const source = tasks.get(id)
  const gates = task.kind === 'repair' ? repairGates(task, tasks) : undefined
  const finding = gates?.some(gate => gate.id === id) || task.findingSourceTaskIds?.includes(id)
  const explicit = finding || task.reviewedTaskId === id || task.sourceTaskId === id
  if (!source || source === task || source.reassigning
    || !(source.status === 'completed' || (explicit && source.status === 'failed' && isVerdictKind(source.kind)))
    || (!explicit && !completedAncestor(tasks, task, source))) {
    throw new Error('Context source unavailable or unauthorized')
  }

  if (task.reviewedAttempt !== undefined) boundTarget(team, tasks, task)
  const target = isVerdictKind(source.kind) || source.reviewedAttempt !== undefined
    ? boundTarget(team, tasks, source) : undefined
  if (finding) {
    // Older failed gates may lack reviewedAttempt. An explicit link cannot
    // disambiguate their evidence once the implementation has been retried.
    const expected = task.sourceTaskId ?? task.reviewedTaskId
    if (!isVerdictKind(source.kind) || (task.kind === 'repair' && !expected)
      || (expected !== undefined && target?.id !== expected)
      || (!gates && source.reviewedAttempt === undefined && (target?.attempt ?? 0) > 1)
      || (task.sourceFindingIds?.length && !source.findings?.some(f => task.sourceFindingIds?.includes(f.id)))) {
      throw new Error('Missing or stale context finding binding')
    }
  }
  return { source, target, findingIds: finding ? task.sourceFindingIds : undefined }
}

function project(source: TeamTask, field: Field, findingIds?: string[]): string | undefined {
  if (field === 'output') return source.output
  const items = field === 'findings' && findingIds !== undefined
    ? source.findings?.filter(f => findingIds.includes(f.id)) : source[field]
  return items === undefined ? undefined : JSON.stringify(items, columns[field])
}

/** Check the entire field before slicing, including secrets straddling a page boundary. */
function containsCapability(team: TeamState, text: string): boolean {
  const exposed = (id?: string) => !!id && text.includes(id)
  return exposed(team.captainSessionId) || team.members.some(m => exposed(m.id))
    || team.tasks.some(t => exposed(t.attemptId) || exposed(t.handoffId) || exposed(t.handoffFromMemberId)
      || t.supplementalEvidence?.some(e => exposed(e.attemptId)))
}

/**
 * Caller authenticates the session and persists the successful read under the team lock.
 * Start each source field at zero and continue only at its returned nextOffset.
 * This is recorded evidence. It does not attest to current workspace bytes.
 */
export function readContext(
  team: TeamState, task: TeamTask, memberName: string, attemptId: string, request: unknown,
  policy: { maxReads: number; maxReadChars: number },
) {
  const members = team.members.filter(m => m.name === memberName)
  const member = members[0]
  const tasks = new Map(team.tasks.map(t => [t.id, t]))
  if (tasks.size !== team.tasks.length || tasks.get(task.id) !== task
    || !member || members.length !== 1 || member.status === 'removed' || member.stopping
    || (member.backend !== 'codex' && !nonblank(member.id))
    || !isMemberAdmitted(team, memberName) || !nonblank(memberName) || memberName !== task.assignee
    || task.reassigning || (task.status !== 'claimed' && task.status !== 'in_progress')
    || !nonblank(attemptId) || task.attemptId !== attemptId
    || (task.kind === 'review' && reviewAssigneeError(team.tasks, task.reviewedTaskId, memberName))) {
    throw new Error('Unauthorized or stale context attempt')
  }
  if (!record(request) || !address(request)
    || Object.keys(request).some(key => !['sourceTaskId', 'field', 'offset'].includes(key))) {
    throw new Error('Invalid context request')
  }
  const { sourceTaskId, field, offset = 0 } = request
  if (!count(offset)) throw new Error('Invalid context request offset')
  const attempt = task.attempt ?? 0
  const history = task.contextReads
  if (!count(attempt) || (history !== undefined && (!isContextReads(history) || history.attempt > attempt))) {
    throw new Error('Invalid context read history')
  }
  const pages = history?.attempt === attempt ? history.pages : []
  if (!count(policy.maxReads) || pages.length >= policy.maxReads
    || !count(policy.maxReadChars) || !policy.maxReadChars) throw new Error('Context read budget exhausted')

  const { source, target, findingIds } = authorizeSource(team, task, tasks, sourceTaskId)
  const data = project(source, field, findingIds)
  if (!data || containsCapability(team, data)) throw new Error('Context field unavailable')
  const hash = createHash('sha256').update(JSON.stringify([
    source.id, source.attempt ?? 0, source.attemptId, source.updatedAt, source.kind, source.status, source.verdict,
    source.reviewedAttempt, target?.id, target?.attempt, target?.attemptId, target?.updatedAt,
  ]))
  for (const key of Object.keys(columns) as Field[]) {
    hash.update(JSON.stringify(key === field ? data : project(source, key, findingIds) ?? null))
  }
  const version = hash.digest('hex')
  let expected = 0
  for (const page of pages) {
    if (page.sourceTaskId !== sourceTaskId) continue
    if (page.version !== version) throw new Error('Stale context source version')
    if (page.field === field) expected = page.offset + page.chars
  }
  if (offset < expected) throw new Error('Repeated context page')
  if (offset !== expected) throw new Error('Invalid context page offset')

  // Iterate only up to this page and one lookahead, without expanding a long output.
  let position = 0
  let text = ''
  let nextOffset: number | undefined
  for (const point of data) {
    if (position === offset + policy.maxReadChars) { nextOffset = position; break }
    if (position >= offset) text += point
    position++
  }
  const chars = position - offset
  if (chars <= 0) throw new Error('Context page out of range')
  task.contextReads = { attempt, pages: [...pages, { sourceTaskId, field, offset, chars, version }] }
  return { text, chars, nextOffset, sourceAttempt: source.attempt ?? 0, reviewedAttempt: source.reviewedAttempt }
}

/** Reconstruct prior pages for a fresh ephemeral process; never charge twice.
 * Reject changed sources, tightened permissions or reduced budgets. */
export function recallPages(team: TeamState, task: TeamTask, member: string, capability: string,
  policy: {maxReads: number; maxReadChars: number}) {
  const history = task.contextReads
  if (!history || history.attempt !== task.attempt) return []
  if (!isContextReads(history) || history.pages.length > policy.maxReads) throw new Error('Context history exceeds policy')
  const copy = { ...task, contextReads: undefined } as TeamTask
  const view = { ...team, tasks: team.tasks.map(t => t === task ? copy : t) }
  return history.pages.map(({sourceTaskId, field, offset, chars, version}) => {
    if (chars > policy.maxReadChars) throw new Error('Context page exceeds policy')
    const request = { sourceTaskId, field, offset }
    const page = readContext(view, copy, member, capability, request, { ...policy, maxReadChars: chars })
    if (copy.contextReads?.pages.at(-1)?.version !== version || page.chars !== chars) throw new Error('Stale context source version')
    return { request, ...page }
  })
}
