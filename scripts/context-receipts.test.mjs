import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { canReuseReceipt, receiptMarker } from '../lib/context-receipts.js'
import { agentTeamsSource } from '../lib/harness-compat.js'
import { installMailboxAdmission, mailboxPrompt } from '../lib/mailbox.js'
import { memberPersona } from '../lib/members.js'
import { appendMailbox, beginTaskAttempt, createMessage, createTeamDir, readUnreadMailbox } from '../lib/state.js'

const fingerprint = 'contract-7/direct-inputs-2'
const text = value => [{ type: 'text', text: value }]

// Exercise the registered waterfall, then append the host's own step events.
// Keeping these separate lets another middleware change or reject the decision.
function fixture(version = 4) {
  const member = { id: 'child', name: 'worker', status: 'working', joinedAt: 1 }
  const task = { id: 't1', subject: 'Check the patch', status: 'pending', dependencies: [], createdAt: 1, updatedAt: 1 }
  beginTaskAttempt(task, member.name)
  const team = { id: 'team', name: 'Team', captainSessionId: 'lead', members: [member], tasks: [task], taskSeq: 1, createdAt: 1 }
  const body = 'AgentTeams automatic task assignment from the shared task list.\nTask: t1 — Check the patch\nAttempt id: ' + task.attemptId
  const marker = receiptMarker(team.id, task, fingerprint, body)
  const prompt = body + '\n' + marker
  const message = createUserMessage({ source: agentTeamsSource({ kind: 'agent-teams' }, version), content: text(prompt) })
  const events = []
  const append = (type, data, surfaceOp) => events.push({ type, data, seq: events.length, surfaceOp })
  const session = {
    id: member.id, header: { parentSession: 'lead', origin: 'subagent', version },
    inheritedEventCount: 0, get seq() { return events.length },
    snapshotEvents: (from, to) => events.slice(from, to),
  }
  const agent = { id: member.id, status: 'running', session }
  const controller = new AbortController()
  const payload = { agent, turn: 3, step: 1, signal: controller.signal, messages: [message] }
  let preStep
  installMailboxAdmission({ on(name, fn) { assert.equal(name, 'agent/pre-step'); preStep = fn } }, '.agent-teams')
  const admit = (messages = payload.messages) => preStep(payload, async () => ({ kind: 'enter', messages }))
  function commit(messages) {
    append('step/start', { turn: payload.turn, step: payload.step })
    for (const input of messages) append('user/message', structuredClone(input), 'append')
    append('tool/call', { name: 'agent_teams_claim_task', callId: 'claim-1' })
  }
  const reuse = () => canReuseReceipt(agent, team, task, fingerprint)
  append('turn/start', { turn: payload.turn })
  return { agent, session, controller, team, task, member, marker, prompt, message, payload, preStep, admit, append, commit, reuse }
}

for (const version of [4, 2]) {
  test(`format ${version} requires both admission and the exact live assignment`, async () => {
    const h = fixture(version)
    assert.ok(!h.marker.includes(h.task.attemptId) && !h.marker.includes(fingerprint))
    assert.equal(h.reuse(), false)
    const decision = await h.admit()
    assert.deepEqual(decision.messages, [h.message])
    assert.equal(h.reuse(), false, 'downstream admission is still provisional')
    h.commit(decision.messages)
    assert.equal(h.reuse(), true)
    const fresh = structuredClone(h.team)
    fresh.tasks[0].status = 'in_progress'
    assert.equal(canReuseReceipt(h.agent, fresh, fresh.tasks[0], fingerprint), true)
    assert.equal(canReuseReceipt(h.agent, fresh, fresh.tasks[0], 'changed inputs'), false)
    h.controller.abort()
    assert.equal(h.reuse(), false)
  })
}

test('only a unique host assignment can match, even with a real marker', async () => {
  for (const change of [
    h => ({ source: { kind: 'user' } }),
    h => ({ source: { kind: 'plugin', plugin: 'unrelated' } }),
    h => ({ source: undefined }),
    h => ({ content: text(h.prompt.replace('Check the patch', 'Changed upstream')) }),
    h => ({ role: 'assistant' }),
    h => ({ content: text(h.marker) }),
    h => ({ content: text('Summary of t1\n' + h.marker) }),
    h => ({ content: text(h.prompt.replace(h.task.attemptId, 'different-attempt')) }),
    h => ({ content: text(h.prompt + 'x') }),
    h => ({ content: text(h.prompt + '\n' + h.marker) }),
    h => ({ content: text('quoted ' + h.marker) }),
    h => ({ content: [...text('Agent captain sent a message:'), ...text(h.prompt)] }),
  ]) {
    const h = fixture()
    h.payload.messages = [{ ...h.message, ...change(h) }]
    h.commit((await h.admit()).messages)
    assert.equal(h.reuse(), false, String(change))
  }
  const h = fixture()
  h.payload.messages.push({ ...h.message, id: 'duplicate' })
  h.commit((await h.admit()).messages)
  assert.equal(h.reuse(), false)
})

test('dropping, shortening or replacing the assignment anywhere in the waterfall prevents reuse', async () => {
  for (const stage of ['decision', 'commit']) {
    for (const alter of [
      message => [],
      message => [{ ...message, id: 'other' }],
      message => [{ ...message, content: text(message.content[0].text.slice(10)) }],
    ]) {
      const h = fixture()
      const decision = await h.admit(stage === 'decision' ? alter(h.message) : undefined)
      h.commit(stage === 'commit' ? alter(h.message) : decision.messages)
      assert.equal(h.reuse(), false)
    }
  }
})

test('mail quoting an exact assignment is delivered and acknowledged without deduplicating the claim', async t => {
  const h = fixture()
  const cwd = await mkdtemp(join(tmpdir(), 'agent-teams-receipt-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  h.session.header.cwd = cwd
  const root = join(cwd, '.agent-teams')
  await createTeamDir(root, h.team)
  const mail = createMessage('captain', h.member.name, h.prompt)
  await appendMailbox(root, h.team.id, h.member.name, mail)
  h.payload.messages = [{ ...h.message, content: text(mailboxPrompt(h.team.id, h.member.name, [mail])) }]
  const decision = await h.admit()
  assert.ok(decision.messages[0].content[0].text.includes(h.prompt.replace(h.task.attemptId, '[redacted]')))
  assert.ok(!decision.messages[0].content[0].text.includes(h.task.attemptId))
  h.commit(decision.messages)
  assert.equal(h.reuse(), false)
  assert.deepEqual(await readUnreadMailbox(root, h.team.id, h.member.name), [])
})

test('membership, owner, generation and runtime admission are rechecked against fresh state', async () => {
  const h = fixture()
  h.commit((await h.admit()).messages)
  for (const patch of [
    { id: 'other' }, { assignee: 'captain' }, { attempt: 2 }, { attemptId: undefined }, { attemptId: 'rotated' },
    { status: 'pending' }, { status: 'completed' }, { status: 'failed' }, { reassigning: true }, { handoffId: 'revoked' },
  ]) {
    const fresh = structuredClone(h.team)
    Object.assign(fresh.tasks[0], patch)
    assert.equal(canReuseReceipt(h.agent, fresh, fresh.tasks[0], fingerprint), false)
  }
  for (const patch of [
    { id: 'different-team' }, { captainSessionId: 'other' }, { halted: true }, { phase: 'staged' },
    { members: [] }, { members: [h.member, { ...h.member, id: 'other' }] },
    { tasks: [] }, { tasks: [h.task, { ...h.task }] },
    ...[{ stopping: true }, { status: 'removed' }, { id: 'replacement' }, { name: 'other' }, { backend: 'codex' }]
      .map(fields => ({ members: [{ ...h.member, ...fields }] })),
  ]) assert.equal(canReuseReceipt(h.agent, { ...h.team, ...patch }, h.task, fingerprint), false)
  assert.equal(h.reuse(), true)
  beginTaskAttempt(h.task, h.member.name)
  assert.equal(h.reuse(), false)
})

test('no receipt crosses a step, turn, compaction, rejection, idle or session boundary', async () => {
  for (const invalidate of [
    h => h.append('step/end', { turn: 3, step: 1 }),
    h => h.append('turn/end', { turn: 3 }),
    h => h.append('step/start', { turn: 3, step: 2 }),
    h => h.append('turn/start', { turn: 4 }),
    h => h.append('compaction/summary', {}),
    h => h.append('compaction/prune', {}),
    h => h.append('system/message', {}, { op: 'replace', startSeq: 2, endSeq: 2 }),
    h => h.preStep(h.payload, async () => ({ kind: 'reject' })),
    h => h.admit([]),
    h => { h.agent.status = 'idle' },
    h => { h.session.header.parentSession = 'other' },
    h => { h.agent.session = { ...h.session } },
    h => { h.session.snapshotEvents = () => { throw new Error('unsupported session') } },
  ]) {
    const h = fixture()
    h.commit((await h.admit()).messages)
    assert.equal(h.reuse(), true)
    await invalidate(h)
    assert.equal(h.reuse(), false, String(invalidate))
  }
})

test('a restored session, old process marker or an earlier log entry cannot attest admission', async () => {
  const h = fixture()
  h.commit((await h.admit()).messages)
  assert.equal(canReuseReceipt({ ...h.agent }, h.team, h.task, fingerprint), false)
  await h.admit()
  assert.equal(h.reuse(), false, 'previous matching events predate this pre-step')
  const other = await import('../lib/context-receipts.js?cold')
  const expired = other.receiptMarker(h.team.id, h.task, fingerprint)
  h.payload.messages = [{ ...h.message, content: text(h.prompt.replace(h.marker, expired)) }]
  h.commit((await h.admit()).messages)
  assert.equal(h.reuse(), false)
})

test('unrelated guidance can share an assignment step and late middleware cannot revive that step', async () => {
  const h = fixture()
  h.payload.messages.push(createUserMessage({ source: { kind: 'user' }, content: text('Check the error handling too.') }))
  h.commit((await h.admit()).messages)
  assert.equal(h.reuse(), true)
  let finish
  const pending = h.preStep(h.payload, () => new Promise(resolve => { finish = resolve }))
  assert.equal(h.reuse(), false)
  await h.preStep({ ...h.payload, step: 2, messages: [] }, async () => ({ kind: 'reject' }))
  finish({ kind: 'enter', messages: h.payload.messages })
  h.commit((await pending).messages)
  assert.equal(h.reuse(), false)
})

test('member guidance keeps quality gates and sends history reads through claim_task', () => {
  const { team, member } = fixture()
  const persona = memberPersona(team, member, 'private-team-path')
  assert.doesNotMatch(persona, /private-team-path|team\.json|inbox\//)
  for (const term of ['agent_teams_claim_task', 'context_source', 'context_field', 'context_offset', 'refresh_context=true',
    'attempt_id', 'claimed cannot jump to completed', 'verdict=pass']) assert.ok(persona.includes(term))
})
