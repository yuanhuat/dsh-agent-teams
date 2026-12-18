/** Same-step DSH handoff deduplication. A receipt never grants task access. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { AGENT_TEAMS_PLUGIN_NAME, findOwnSessionEvent } from './harness-compat.ts'
import { CAPTAIN_KEY, isMemberAdmitted } from './state.ts'
import type { TeamState, TeamTask } from './types.ts'

const prefix = 'AgentTeams context receipt: '
const processKey = randomBytes(32)

/** Include once on its own line in the DSH assignment. Old process markers expire on restart. */
export function receiptMarker(teamId: string, task: TeamTask, fingerprint: string, body: string): string {
  const scope = [teamId, task.id, task.assignee, task.attempt, task.attemptId, fingerprint, body]
  return prefix + createHmac('sha256', processKey).update(JSON.stringify(scope)).digest('base64url')
}

interface Assignment {
  id: string
  marker: string
  body: string
  digest: string
}

/** Only the first block may carry the signed assignment. Harness 0.2.2
 * appends a runtime block to initial messages. Bind all blocks on admission. */
function assignment(messages: readonly UserMessage[], initial = false): Assignment | undefined {
  let result: Assignment | undefined
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'text' || !block.text.includes(prefix)) continue
      const source = message.source as { kind?: string; plugin?: string } | undefined
      if (result || message.role !== 'user' || !message.id || message.content[0] !== block || (!initial && message.content.length !== 1)
        || !((initial && source?.kind === 'user') || source?.kind === 'agent-teams' || (source?.kind === 'plugin' && source.plugin === AGENT_TEAMS_PLUGIN_NAME))) return
      const text = block.text
      const lines = text.split(/\r?\n/u).filter(line => line.includes(prefix))
      const marker = lines[0]
      if (lines.length !== 1 || !marker?.startsWith(prefix) || !/^[\w-]{43}$/u.test(marker.slice(prefix.length))
        || text.trim() === marker) return
      const digest = createHash('sha256').update(source.kind).update(JSON.stringify(message.content), 'utf16le').digest('hex')
      if (!text.endsWith('\n' + marker)) return
      result = { id: message.id, marker, digest, body: text.slice(0, -(marker.length + 1)) }
    }
  }
  return result
}

interface Step {
  session: Agent['session']
  sessionId: string
  parent: string
  cwd: Agent['session']['header']['cwd']
  turn: number
  step: number
  signal: AbortSignal
  fromSeq: number
  input: Assignment
  admitted: boolean
}

const steps = new WeakMap<Agent, Step>()

/** Invalidate before awaiting downstream middleware, including on rejection or failure. */
export function beginReceiptStep({ agent, turn, step, signal, messages }: {
  agent: Agent; turn: number; step: number; signal: AbortSignal; messages: readonly UserMessage[]
}): ((admitted: readonly UserMessage[]) => void) | undefined {
  steps.delete(agent)
  const { session } = agent
  const parent = session?.header?.parentSession
  if (!parent || !agent.id || session.id !== agent.id || signal?.aborted !== false
    || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || !Number.isSafeInteger(session.seq)
    || !Array.isArray(messages)) return
  // Harness labels the child activation prompt as user, unlike queued
  // followups. Only accept it at the first step; the exact body still needs
  // the per-process HMAC for this owner, generation and current contract.
  const initial = turn === 1 && step === 1
  const input = assignment(messages, initial)
  if (!input) return
  const receipt: Step = {
    session, sessionId: agent.id, parent, cwd: session.header.cwd, turn, step, signal,
    fromSeq: session.seq, input, admitted: false,
  }
  steps.set(agent, receipt)
  return admitted => {
    const accepted = assignment(admitted, initial)
    receipt.admitted = accepted?.id === input.id && accepted.digest === input.digest
  }
}

/** An outer hook can still drop or rewrite a pre-step decision. Verify the committed
 * user message in the open step, never a queued message or a historical match. */
function currentInput(receipt: Step, taskId: string, attemptId: string): boolean {
  const { session, input, fromSeq } = receipt
  let found = false
  const boundary = findOwnSessionEvent(session, event => {
    const op = (event as { surfaceOp?: unknown }).surfaceOp
    if (event.type.startsWith('compaction/') || (op !== undefined && op !== 'append')) return true
    if (event.type === 'user/message') {
      if (event.data.id !== input.id) return event.data.content.some(block => block.type === 'text' && block.text.includes(prefix))
      if (found || op !== 'append' || assignment([event.data], receipt.turn === 1 && receipt.step === 1)?.digest !== input.digest) return true
      // A marker left behind in a summary cannot replace the assignment.
      const block = event.data.content[0]
      if (block?.type !== 'text') return true
      const body = block.text.replace(input.marker, '')
      if (!body.includes(taskId) || !body.includes(attemptId)) return true
      found = true
    }
    return event.type === 'step/start' || event.type === 'step/end' || event.type === 'turn/start' || event.type === 'turn/end'
  }, { order: 'newest', fromSeq })
  return found && boundary?.type === 'step/start' && boundary.seq >= fromSeq
    && boundary.data.turn === receipt.turn && boundary.data.step === receipt.step
}

/** Call only after ordinary claim authorization, with the fresh task under the team lock. */
export function canReuseReceipt(agent: Agent, team: TeamState, task: TeamTask, fingerprint: string): boolean {
  const receipt = steps.get(agent)
  if (!receipt?.admitted || receipt.signal.aborted || agent.status !== 'running'
    || agent.session !== receipt.session || agent.id !== receipt.sessionId || agent.session.id !== agent.id
    || agent.session.header.cwd !== receipt.cwd || agent.session.header.parentSession !== receipt.parent
    || team.captainSessionId !== receipt.parent || team.captainSessionId === agent.id) return false
  const owner = task.assignee
  if (!owner || owner === CAPTAIN_KEY || !isMemberAdmitted(team, owner)
    || (task.status !== 'claimed' && task.status !== 'in_progress') || task.reassigning
    || task.handoffId !== undefined || task.handoffFromMemberId !== undefined
    || !task.attemptId?.trim() || !Number.isSafeInteger(task.attempt) || (task.attempt ?? 0) < 1
    || !fingerprint?.trim() || receipt.input.marker !== receiptMarker(team.id, task, fingerprint, receipt.input.body)) return false
  const members = team.members.filter(member => member.status !== 'removed' && (member.id === agent.id || member.name === owner))
  const member = members[0]
  if (members.length !== 1 || !member || member.id !== agent.id || member.name !== owner || member.stopping
    || (member.backend !== undefined && member.backend !== 'dsh')) return false
  const candidates = team.tasks.filter(item => item.id === task.id || item.attemptId === task.attemptId
    || (item.assignee === owner && (item.status === 'claimed' || item.status === 'in_progress' || item.reassigning)))
  if (candidates.length !== 1 || candidates[0] !== task) return false
  try {
    return currentInput(receipt, task.id, task.attemptId)
  } catch {
    // Unsupported or unreadable session history must never break a valid claim.
    return false
  }
}
