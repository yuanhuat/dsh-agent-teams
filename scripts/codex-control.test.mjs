import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createTeamDir, initialRunningRuntimeControl, readMailbox, readPendingMailbox, readTeam, writeTeam,
} from '../lib/state.js'

// Exercise real durable state and locking with a controllable CLI drain.
const fakeRuntime = `data:text/javascript,${encodeURIComponent(`
  export const runs = new Map()
  export const key = (team, member) => JSON.stringify([team.captainSessionId, team.id, member.name])
  export const codexRunning = (team, member) => runs.has(key(team, member))
  export const stopCodexMember = async (team, member) => {
    const id = key(team, member)
    await runs.get(id)?.()
    runs.delete(id)
  }
`)}`
const { runs, key } = await import(fakeRuntime)
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './codex-runtime.js' && context.parentURL?.endsWith('/runtime-control.js')) {
      return { url: fakeRuntime, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const {
  compactTeamSession, pauseTeamWork, resumeTeamWork, RuntimeControlError, sendDirectTeamMessage, switchTeamModels,
} = await import('../lib/runtime-control.js')
hook.deregister()

async function fixture(t, status = 'paused') {
  const stateRoot = await mkdtemp(join(tmpdir(), 'codex-control-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const member = {
    id: '', name: 'worker', backend: 'codex', provider: 'codex', sandbox: 'read-only',
    model: 'test-model', reasoningEffort: 'high', joinedAt: 1, status: status === 'running' ? 'working' : 'idle',
  }
  const task = {
    id: 't1', subject: 'Check output', status: 'in_progress', assignee: member.name, dependencies: [],
    attempt: 2, attemptId: 'attempt-two', createdAt: 1, updatedAt: 1,
  }
  const team = {
    id: 'test', name: 'Test', phase: 'running', captainSessionId: 'lead', createdAt: 1,
    taskSeq: 1, members: [member], tasks: [task], runtimeControl: { ...initialRunningRuntimeControl(), status },
  }
  await createTeamDir(stateRoot, team)
  const id = key(team, member)
  t.after(() => runs.delete(id))
  const captain = {
    id: team.captainSessionId, status: 'idle', cancel() {}, steer() {},
    session: { header: { cwd: stateRoot }, events: [], append() {} },
  }
  const ctx = {
    logger: { warn() {}, debug() {} },
    agents: { get(sessionId) { assert.notEqual(sessionId, ''); return undefined } },
  }
  const input = {
    stateRoot, teamId: team.id, captain, ctx, inFlightResumes: new Map(),
    scheduler: { kickTeam: t.mock.fn() }, dispatchMember: t.mock.fn(async () => true),
  }
  return { input, team, member, task, id, read: () => readTeam(stateRoot, team.id) }
}

const conflict = error => error instanceof RuntimeControlError && error.status === 409

test('pause waits for an empty-ID CLI even without a captain and after request cancellation', async t => {
  const { input, id, read, task } = await fixture(t, 'running')
  const stopping = Promise.withResolvers()
  const drained = Promise.withResolvers()
  runs.set(id, () => { stopping.resolve(); return drained.promise })
  const pause = pauseTeamWork({ ...input, captain: undefined, signal: AbortSignal.abort() })
  await stopping.promise
  assert.equal((await read()).runtimeControl.status, 'pausing')
  await assert.rejects(resumeTeamWork(input), conflict)
  assert.equal(input.dispatchMember.mock.callCount(), 0)
  drained.resolve()
  const paused = await pause
  assert.equal(paused.status, 'paused')
  assert.equal((await read()).members[0].status, 'idle')
  assert.deepEqual((await read()).tasks[0], task)

  input.dispatchMember.mock.mockImplementation(async () => { runs.set(id, () => {}); return true })
  const resume = { ...input, expectedRevision: paused.revision, requestId: 'resume-1' }
  assert.equal((await resumeTeamWork(resume)).status, 'running')
  assert.equal((await resumeTeamWork(resume)).status, 'already_running')
  assert.equal(input.dispatchMember.mock.callCount(), 1)
  const [, teamId, name, prompt, , mode, attempt] = input.dispatchMember.mock.calls[0].arguments
  assert.deepEqual([teamId, name, mode, attempt], ['test', 'worker', 'queue', task.attemptId])
  assert.doesNotMatch(prompt, /attempt-two|attempt_id|agent_teams_/)
  const resumed = await read()
  assert.equal(resumed.members[0].id, '')
  assert.equal(resumed.members[0].status, 'working')
  assert.equal(input.scheduler.kickTeam.mock.callCount(), 1)
})

test('live registry overrides stale paused state and a failed drain prevents redispatch', async t => {
  const { input, id, read } = await fixture(t)
  runs.set(id, () => { throw new Error('raw child output') })
  await assert.rejects(resumeTeamWork(input), conflict)
  const failed = await pauseTeamWork(input)
  assert.equal(failed.status, 'partial')
  assert.doesNotMatch(JSON.stringify(failed), /raw child output/)
  assert.equal((await read()).members[0].status, 'working')
  await assert.rejects(resumeTeamWork(input), conflict)
  assert.equal(input.dispatchMember.mock.callCount(), 0)
  runs.set(id, () => {})
  assert.equal((await pauseTeamWork(input)).status, 'paused')
})

test('adopting a restarted team clears stale CLI activity without launching work', async t => {
  const { input, team, task, read } = await fixture(t, 'running')
  team.runtimeControl.ownerId = 'previous-process'
  await writeTeam(input.stateRoot, team)
  assert.equal((await pauseTeamWork(input)).alreadyPaused, true)
  const after = await read()
  assert.equal(after.runtimeControl.status, 'paused')
  assert.equal(after.members[0].status, 'idle')
  assert.equal(after.tasks[0].attemptId, task.attemptId)
  assert.equal(input.dispatchMember.mock.callCount(), 0)
})

test('a pause during dispatch wins over a late resume receipt', async t => {
  const { input, id, read } = await fixture(t)
  input.dispatchMember.mock.mockImplementation(async () => {
    runs.set(id, () => {})
    await pauseTeamWork(input)
    return true
  })
  await assert.rejects(resumeTeamWork(input), conflict)
  const after = await read()
  assert.equal(after.runtimeControl.status, 'paused')
  assert.equal(after.members[0].status, 'idle')
  assert.equal(input.scheduler.kickTeam.mock.callCount(), 0)
})

test('a fast CLI settlement survives the resume receipt', async t => {
  const { input, read } = await fixture(t)
  input.dispatchMember.mock.mockImplementation(async () => {
    const settled = await read()
    settled.tasks[0].status = 'failed'
    settled.members[0].lastError = 'CLI exited'
    await writeTeam(input.stateRoot, settled)
    return true
  })
  await resumeTeamWork(input)
  const after = await read()
  assert.equal(after.members[0].status, 'idle')
  assert.equal(after.members[0].lastError, 'CLI exited')
})

test('an open CLI task without a current attempt cannot be resumed or messaged', async t => {
  const { input, team, task, member } = await fixture(t)
  delete task.attemptId
  await writeTeam(input.stateRoot, team)
  await assert.rejects(sendDirectTeamMessage({ ...input, to: member.name, content: 'Check' }), conflict)
  assert.deepEqual(await readMailbox(input.stateRoot, team.id, member.name), [])
  const result = await resumeTeamWork(input)
  assert.equal(result.status, 'partial')
  assert.match(result.memberErrors.worker, /attempt/)
  assert.equal(input.dispatchMember.mock.callCount(), 0)
  assert.equal(input.scheduler.kickTeam.mock.callCount(), 0)
})

for (const status of ['running', 'paused']) {
  test(`CLI guidance stays pending on the current attempt while ${status}`, async t => {
    const { input, id, team, member, task, read } = await fixture(t, status)
    if (status === 'running') runs.set(id, () => {})
    const result = await sendDirectTeamMessage({ ...input, to: member.name, content: 'Check the logs' })
    assert.equal(result.delivered, false)
    assert.equal(result.selectiveWake, false)
    assert.equal(input.dispatchMember.mock.callCount(), 0)
    assert.deepEqual((await read()).runtimeControl, team.runtimeControl)
    const pending = await readPendingMailbox(input.stateRoot, team.id, member.name)
    assert.equal(pending.length, 1)
    assert.deepEqual(pending[0], {
      id: result.messageId, from: 'user', to: member.name, content: 'Check the logs',
      ts: pending[0].ts, taskId: task.id, attemptId: task.attemptId,
    })
  })
}

test('idle CLI chat, DSH switches and compaction fail explicitly without mutations', async t => {
  const { input, team, task, member, read } = await fixture(t)
  task.status = 'completed'
  await writeTeam(input.stateRoot, team)
  const unsupported = error => conflict(error) && /Codex CLI/.test(error.message)
  await assert.rejects(sendDirectTeamMessage({ ...input, to: member.name, content: 'Hello' }), unsupported)
  await assert.rejects(switchTeamModels({
    ...input, captainModel: { provider: 'dsh', model: 'other' },
    members: [{ memberName: member.name, provider: 'codex', model: 'other' }],
  }), unsupported)
  await assert.rejects(compactTeamSession({ ...input, memberName: member.name }), unsupported)
  assert.deepEqual(await readMailbox(input.stateRoot, team.id, member.name), [])
  assert.equal(input.dispatchMember.mock.callCount(), 0)
  assert.deepEqual(await read(), team)
})
