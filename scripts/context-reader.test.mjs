import assert from 'node:assert/strict'
import test from 'node:test'
import { isContextReads, readContext } from '../lib/context-reader.js'

const policy = { maxReads: 3, maxReadChars: 2 }
const request = { sourceTaskId: 't1', field: 'output' }
const finding = { id: 'F1', severity: 'high', problem: 'broken', requiredFix: 'repair' }

function fixture() {
  const base = { status: 'completed', dependencies: [], createdAt: 1, updatedAt: 2 }
  const source = { ...base, id: 't1', subject: 'base', kind: 'implementation', attempt: 1,
    attemptId: 'source-token', output: 'A😀𐐀中Z', changedPaths: ['src/a.ts'] }
  const gate = { ...base, id: 't2', subject: 'check', dependencies: ['t1'], kind: 'review',
    reviewedTaskId: 't1', reviewedAttempt: 1, verdict: 'pass', output: 'checked' }
  const other = { ...base, id: 't3', subject: 'unrelated', output: 'hidden', attemptId: 'other-token' }
  const task = { ...base, id: 't4', subject: 'work', dependencies: ['t2'], status: 'claimed',
    attempt: 1, attemptId: 'worker-token', assignee: 'worker' }
  const member = { name: 'worker', id: 'worker-session', joinedAt: 1, status: 'working' }
  const team = { name: 'team', id: 'team', captainSessionId: 'captain-session', createdAt: 1,
    members: [member], tasks: [source, gate, other, task], taskSeq: 4 }
  return { team, source, gate, other, task, member }
}

function read({ team, task }, args = request, limits = policy) {
  return readContext(team, task, 'worker', task.attemptId, args, limits)
}

test('Unicode offsets, history and the shared quota survive JSON persistence and resume', () => {
  const f = fixture()
  const before = structuredClone(f.team)
  const first = read(f)
  assert.equal(first.text, 'A😀')
  assert.equal(first.chars, 2)
  assert.equal(first.nextOffset, 2)
  const { contextReads } = f.task
  assert.ok(isContextReads(contextReads))
  assert.doesNotMatch(JSON.stringify(contextReads), /token|session|😀/)
  before.tasks[3].contextReads = contextReads
  assert.deepEqual(f.team, before)
  const team = JSON.parse(JSON.stringify(f.team))
  const task = team.tasks[3]
  const resumed = { team, task }
  team.runtimeControl = { status: 'paused', ownerId: '' }
  assert.throws(() => read(resumed, { ...request, offset: 2 }), /attempt/)
  team.runtimeControl.status = 'running'
  task.status = 'in_progress'
  assert.throws(() => read(resumed, { ...request, offset: 2 }, { ...policy, maxReads: 1 }), /budget/)
  assert.throws(() => read(resumed), /Repeated/)
  assert.throws(() => read(resumed, { ...request, offset: 3 }), /offset/)
  assert.deepEqual(task.contextReads, contextReads)
  const second = read(resumed, { ...request, offset: first.nextOffset })
  const last = read(resumed, { ...request, offset: second.nextOffset })
  assert.equal(second.text, '𐐀中')
  assert.equal(last.text, 'Z')
  assert.equal(last.nextOffset, undefined)
  assert.throws(() => read(resumed, { ...request, field: 'changedPaths' }), /budget/)
  task.attempt++
  task.attemptId = 'next-token'
  assert.equal(read(resumed).text, first.text)
  assert.equal(task.contextReads.pages.length, 1)
})

test('only the admitted owner of this exact locked task and attempt can read', () => {
  const f = fixture()
  const { task, team } = f
  for (const [candidate, name, token] of [
    [{ ...task }, 'worker', task.attemptId], [task, 'other', task.attemptId], [task, 'worker', 'revoked'],
  ]) assert.throws(() => readContext(team, candidate, name, token, request, policy), /attempt/)
  for (const change of [
    f => { f.team.members = [] }, f => { f.member.id = '' }, f => { f.member.status = 'removed' },
    f => { f.member.stopping = true },
    f => { f.task.assignee = 'other' }, f => { f.task.attemptId = '' }, f => { f.task.status = 'completed' },
    f => { f.task.reassigning = true }, f => { f.team.phase = 'staged' }, f => { f.team.halted = true },
    f => { f.team.runtimeControl = { status: 'partial', ownerId: '', activeMemberNames: [] } },
    f => { f.team.tasks.push({ ...f.source }) },
    f => { Object.assign(f.task, { kind: 'review', reviewedTaskId: 't1' }); f.source.assignee = 'worker' },
  ]) {
    const state = fixture()
    change(state)
    assert.throws(() => read(state), /attempt/)
    assert.equal(state.task.contextReads, undefined)
  }
  Object.assign(f.member, { backend: 'codex', id: '' })
  assert.equal(read(f).text, 'A😀')
})

test('completed paths only, even with cycles, missing nodes and duplicate edges', () => {
  const f = fixture()
  f.task.dependencies.push('missing', 't2', 't4')
  f.source.dependencies = ['t2']
  for (const sourceTaskId of ['t3', 't4', 'missing', '../team.json']) {
    assert.throws(() => read(f, { ...request, sourceTaskId }), /unauthorized/)
  }
  f.gate.status = 'failed'
  assert.throws(() => read(f), /unauthorized/)
  assert.throws(() => read(f, { ...request, sourceTaskId: 't2' }), /unauthorized/)
  f.gate.status = 'completed'
  assert.equal(read(f).text, 'A😀')
  f.task.dependencies = []
  assert.throws(() => read(f, { ...request, offset: 2 }), /unauthorized/)
  f.task.reviewedTaskId = f.source.id
  assert.equal(read(f, { ...request, offset: 2 }).text, '𐐀中')
})

test('explicit failed review and verification evidence remains scoped to its implementation and findings', () => {
  const f = fixture()
  Object.assign(f.gate, { status: 'failed', verdict: 'needs_revision', findings: [
    { ...finding, attemptId: 'source-token' }, { ...finding, id: 'F2', problem: 'excluded' },
  ] })
  Object.assign(f.task, { kind: 'repair', dependencies: [], sourceTaskId: 't1', sourceFindingIds: ['F1'] })
  const args = { sourceTaskId: 't2', field: 'findings' }
  const limits = { ...policy, maxReadChars: 1000 }
  assert.throws(() => read(f, args), /unauthorized/)
  f.task.findingSourceTaskIds = ['t2']
  f.task.sourceTaskId = 't3'
  assert.throws(() => read(f, args), /binding/)
  f.task.sourceTaskId = 't1'
  f.task.sourceFindingIds = ['unknown']
  assert.throws(() => read(f, args), /binding/)
  f.task.sourceFindingIds = ['F1']
  f.gate.reviewedAttempt = 0
  assert.throws(() => read(f, args), /Stale/)
  f.gate.reviewedAttempt = 1
  assert.equal(read(f).text, 'A😀')
  assert.equal(read(f, args, limits).text, JSON.stringify([finding]))
  assert.equal(f.gate.status, 'failed')
  const verification = fixture()
  Object.assign(verification.task, { ...f.task, contextReads: undefined, sourceFindingIds: [] })
  Object.assign(verification.gate, { status: 'failed', kind: 'verification', verdict: undefined,
    reviewedTaskId: undefined, reviewedAttempt: undefined })
  assert.equal(read(verification, { ...args, field: 'output' }, limits).text, 'checked')
  verification.source.attempt++
  assert.throws(() => read(verification, { ...args, field: 'output' }), /binding/)
})

test('a failed requirements verdict can be explicitly linked without adding a dependency', () => {
  const f = fixture()
  f.task.dependencies = []
  f.task.findingSourceTaskIds = ['t2']
  Object.assign(f.gate, { kind: 'requirements', status: 'failed', verdict: 'reject', dependencies: [],
    reviewedTaskId: undefined, reviewedAttempt: undefined, findings: [finding] })
  assert.equal(read(f, { sourceTaskId: 't2', field: 'output' }).text, 'ch')
  assert.throws(() => read(f), /unauthorized/)
  assert.deepEqual(f.task.dependencies, [])
})

test('legacy generation zero is readable only with a valid owner capability and matching binding', () => {
  const f = fixture()
  delete f.source.attempt
  delete f.source.attemptId
  Object.assign(f.task, { kind: 'review', dependencies: [], reviewedTaskId: 't1', reviewedAttempt: 1 })
  assert.throws(() => read(f), /Stale/)
  f.task.reviewedAttempt = 0
  assert.equal(read(f).sourceAttempt, 0)
  delete f.task.attemptId
  assert.throws(() => read(f, { ...request, offset: 2 }), /attempt/)
})

test('source attempts, content and verdict bindings are rechecked on every page', () => {
  for (const change of [
    f => { f.source.attempt++ }, f => { f.source.attemptId = 'rotated' },
    f => { f.source.output = 'A😀new' }, f => { f.source.changedPaths.push('another') },
  ]) {
    const f = fixture()
    read(f)
    change(f)
    assert.throws(() => read(f, { ...request, offset: 2 }), /Stale/)
    assert.throws(() => read(f, { ...request, field: 'changedPaths' }), /Stale/)
    assert.equal(f.task.contextReads.pages.length, 1)
  }
  const f = fixture()
  const args = { ...request, sourceTaskId: 't2' }
  assert.throws(() => read(f, { ...args, offset: 2 }), /offset/)
  read(f, args)
  f.source.attempt++
  assert.throws(() => read(f, { ...args, offset: 2 }), /Stale/)
  f.gate.reviewedAttempt++
  assert.throws(() => read(f, { ...args, offset: 2 }), /Stale/)
  f.source.attempt--
  f.gate.reviewedAttempt--
  f.gate.reviewedArtifacts = [{ path: 'src/a.ts', present: false }]
  assert.throws(() => read(f, { ...args, offset: 2 }), /Stale/)
})

test('structured evidence has fixed keys and stable JSON across interleaved reads', () => {
  const f = fixture()
  const values = {
    changedPaths: ['src/a.ts'],
    commandsRun: [{ command: 'check', status: 'passed', exitCode: 0, evidence: 'ok' }],
    acceptanceResults: [{ criterion: 'works', status: 'passed', evidence: 'ok' }],
    reviewedArtifacts: [{ path: 'src/a.ts', present: false }],
  }
  Object.assign(f.source, values)
  const limits = { maxReads: 6, maxReadChars: 1000 }
  const args = { ...request, field: 'commandsRun' }
  const first = read(f, args)
  f.source.commandsRun = [{ evidence: 'ok', exitCode: 0, status: 'passed', command: 'check', session: 'hidden' }]
  for (const [field, value] of Object.entries(values)) {
    const start = field === args.field ? first.text : ''
    const page = read(f, { ...request, field, offset: start.length }, limits)
    assert.equal(start + page.text, JSON.stringify(value))
  }
  assert.ok(isContextReads(f.task.contextReads))
  assert.throws(() => read(f, { ...args, offset: JSON.stringify(values.commandsRun).length }, limits), /range/)
})

test('reject malformed requests, private data and invalid limits without leaking or charging', () => {
  const f = fixture()
  for (const args of [
    null, [], 'output', {}, { ...request, path: 'team.json' }, Object.create(request),
    ...['attemptId', 'supplementalEvidence', '__proto__', 'constructor', 'mail', 'logs'].map(field => ({ ...request, field })),
    ...[-1, 0.5, null, '0', Infinity, NaN, 2 ** 53].map(offset => ({ ...request, offset })),
  ]) assert.throws(() => read(f, args), /Invalid context request/)
  for (const value of [0, -1, 0.5, NaN, Infinity]) {
    assert.throws(() => read(f, request, { ...policy, maxReads: value }), /budget/)
    assert.throws(() => read(f, request, { ...policy, maxReadChars: value }), /budget/)
  }
  for (const output of [undefined, '', 'other-token', 'prefix worker-token', 'worker-session', 'captain-session']) {
    f.source.output = output
    assert.throws(() => read(f), { message: 'Context field unavailable' })
  }
  assert.equal(f.task.contextReads, undefined)
})

test('invalid durable histories cannot silently reset a quota', () => {
  const f = fixture()
  read(f)
  const history = f.task.contextReads
  const [page] = history.pages
  for (const bad of [
    null, [], {}, { ...history, attempt: -1 }, { ...history, pages: [] }, { ...history, pages: [page, page] },
    ...[{ field: 'attemptId' }, { version: '' }, { chars: 0 }, { offset: 1 }, { token: 'private' }]
      .map(change => ({ ...history, pages: [{ ...page, ...change }] })),
  ]) {
    assert.equal(isContextReads(bad), false)
    f.task.contextReads = bad
    assert.throws(() => read(f), /history/)
  }
})
