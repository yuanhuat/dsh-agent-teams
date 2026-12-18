import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { codexRunning, installCodex, stopCodexMember } from '../lib/codex-runtime.js'
import {
  appendMailbox, beginTaskAttempt, createMessage, createTeamDir, initialRunningRuntimeControl,
  readTeam, readUnreadMailbox, writeTeam,
} from '../lib/state.js'

async function until(probe) {
  const end = Date.now() + 5000
  do {
    const value = await probe()
    if (value) return value
    await delay(5)
  } while (Date.now() < end)
  assert.fail('Timed out waiting for ' + probe)
}

async function fixture(t, legacy = 1, execution) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'agent-teams-scopes-')))
  const a = join(base, 'a'), b = join(base, 'b'), alias = join(base, 'alias')
  await mkdir(a)
  await mkdir(b)
  await symlink(a, alias, 'junction')
  const codex = { enabled: true, models: ['model', 'alternate'], efforts: ['high'], maxConcurrency: legacy }
  const policy = execution && { codex, maxMembers: 8, execution: execution(a, b) }
  const requests = [], warnings = [], settled = [], suspended = []
  let dispose
  const ctx = {
    effect(setup) { dispose = setup() },
    logger: { warn(message) { warnings.push(message) } },
  }
  // Like the real runner, own the timeout and settle only when the CLI exits.
  const execute = input => {
    let timer
    return new Promise((resolve, reject) => {
      const worker = JSON.parse(input.prompt.split('\n').at(-1)).worker
      const request = { ...input, worker, resolve }
      requests.push(request)
      timer = setTimeout(() => reject(new Error('Codex timed out')), input.timeoutMs)
      input.signal.addEventListener('abort', () => {
        if (!request.holdExit) reject(new Error('Codex aborted'))
      }, { once: true })
    }).finally(() => clearTimeout(timer))
  }
  const dispatch = installCodex(ctx, codex, execute, policy)
  t.after(async () => {
    for (const request of requests) if (request.holdExit) request.resolve('late')
    await dispose()
    await rm(base, { recursive: true, force: true })
    assert.deepEqual(warnings, [])
  })

  async function create(workspace, id, names, limits, overrides = {}) {
    const root = join(workspace, '.agent-teams')
    const now = Date.now()
    const members = names.map(name => ({
      name, id: '', backend: 'codex', provider: 'codex', model: 'model', reasoningEffort: 'high',
      status: 'working', joinedAt: now, ...overrides[name],
    }))
    const tasks = names.map(name => {
      const task = { id: 'task-' + name, subject: name, dependencies: [], createdAt: now }
      beginTaskAttempt(task, name)
      return task
    })
    const team = {
      id, name: id, captainSessionId: join(workspace, id), createdAt: now,
      runtimeControl: initialRunningRuntimeControl(), phase: 'running', members, tasks, taskSeq: tasks.length, limits,
    }
    await createTeamDir(root, team)
    return members.map((member, i) => {
      const { attemptId: attempt, id: taskId } = tasks[i]
      const { name } = member
      const start = () => dispatch({
        workspace, root, team, member, attempt,
        summary: text => text,
        async finish(fresh, worker, task, result, error) {
          worker.status = 'idle'
          worker.lastError = error
          task.status = error ? 'failed' : 'completed'
          task.output = result ?? error
          await writeTeam(root, fresh)
        },
        async suspended() { suspended.push(name) },
        async settled() { settled.push(name) },
      })
      return {
        start, attempt, root, id, name,
        running: () => codexRunning(team, member),
        stop: () => stopCodexMember(team, member),
        load: () => readTeam(root, id),
        guide: content => appendMailbox(root, id, name, {
          ...createMessage('captain', name, content), taskId, attemptId: attempt,
        }),
        unread: () => readUnreadMailbox(root, id, name),
      }
    })
  }
  const request = (name, index = 0) => until(() => requests.filter(r => r.worker === name)[index])
  const order = () => requests.map(r => r.worker)
  return { a, b, alias, policy, create, request, order, dispose, settled, suspended }
}

test('oldest eligible turn wins across team, canonical workspace and plugin caps', async t => {
  const f = await fixture(t, 1, (a, b) => ({
    defaults: { timeoutMs: 30000 },
    ceilings: { maxConcurrency: 3, timeoutMs: 120000 },
    workspaces: [
      { path: a, ceilings: { maxConcurrency: 2, timeoutMs: 90000 } },
      { path: b, defaults: { timeoutMs: 60000 }, ceilings: { maxConcurrency: 2 } },
    ],
  }))
  const first = await f.create(f.a, 'one', ['a1', 'a2'], { maxConcurrency: 1, timeoutMs: 40000 },
    { a1: { timeoutMs: 80000 } })
  const second = await f.create(f.a, 'two', ['a3', 'a4'])
  const third = await f.create(f.alias, 'three', ['a5'])
  const other = await f.create(f.b, 'one', ['b1', 'b2'], { maxConcurrency: 2 })
  const all = [...first, ...second, ...third, ...other]
  for (const job of all) assert.equal(job.start(), true)
  const [a1, a3, b1] = await Promise.all(['a1', 'a3', 'b1'].map(name => f.request(name)))
  assert.deepEqual(f.order().sort(), ['a1', 'a3', 'b1'])
  assert.equal(a1.timeoutMs, 80000)
  assert.equal(a3.timeoutMs, 30000)
  assert.equal(b1.timeoutMs, 60000)
  assert.ok(all.every(job => job.running()))

  a1.resolve('done')
  const a2 = await f.request('a2')
  assert.equal(a2.timeoutMs, 40000)
  assert.deepEqual(f.order().slice(3), ['a2'])
  a2.resolve('done')
  const a5 = await f.request('a5')
  assert.deepEqual(f.order().slice(3), ['a2', 'a5'])
  a5.resolve('done')
  const b2 = await f.request('b2')
  assert.equal(b2.timeoutMs, 60000)
  a3.resolve('done')
  const a4 = await f.request('a4')
  assert.deepEqual(f.order().slice(3), ['a2', 'a5', 'b2', 'a4'])
  for (const request of [b1, b2, a4]) request.resolve('done')
  await until(() => f.settled.length === all.length)
  assert.ok(all.every(job => !job.running()))
})

test('legacy aggregate cap holds until exit, queued cancellation and disposal drain cleanly', async t => {
  const f = await fixture(t)
  const [active, cancelled] = await f.create(f.a, 'one', ['active', 'cancelled'])
  const [other] = await f.create(f.b, 'two', ['other'], { timeoutMs: 100 })
  assert.ok(active.start())
  const first = await f.request('active')
  first.holdExit = true
  assert.ok(cancelled.start())
  assert.equal(cancelled.start(), false)
  assert.ok(other.start())
  await cancelled.stop()
  assert.equal(cancelled.running(), false)
  const stopping = active.stop()
  assert.ok(first.signal.aborted)
  await delay(30)
  assert.ok(active.running())
  assert.deepEqual(f.order(), ['active'])
  first.resolve('stale result')
  await stopping
  const next = await f.request('other')
  assert.equal(next.timeoutMs, 100)
  assert.equal((await active.load()).tasks[0].output, undefined)
  assert.ok(cancelled.start())
  const retry = await f.request('cancelled')
  await until(() => f.settled.includes('other'))
  assert.equal((await other.load()).tasks[0].output, 'Codex timed out')
  assert.ok(active.start())
  await f.dispose()
  assert.ok(retry.signal.aborted)
  assert.deepEqual(f.order(), ['active', 'other', 'cancelled'])
  assert.deepEqual(f.settled, ['other'])
  assert.ok(!active.running() && !cancelled.running())
  assert.equal(active.start(), false)
})

test('separate plugin installations have independent capacity and disposal', async t => {
  const left = await fixture(t)
  const right = await fixture(t)
  const [one] = await left.create(left.a, 'team', ['worker'])
  const [two] = await right.create(right.a, 'team', ['worker'])
  assert.ok(one.start())
  assert.ok(two.start())
  const [first, second] = await Promise.all([left.request('worker'), right.request('worker')])
  await left.dispose()
  assert.ok(first.signal.aborted)
  assert.ok(two.running() && !second.signal.aborted)
  second.resolve('done')
  await until(() => right.settled.length === 1)
  assert.equal((await two.load()).tasks[0].status, 'completed')
})

test('guidance yields to queued work and maxTurns preserves unread mail for explicit resume', async t => {
  const f = await fixture(t, 1, () => ({ ceilings: { maxTurns: 10 } }))
  const [worker, peer] = await f.create(f.a, 'team', ['worker', 'peer'], { maxTurns: 2 })
  assert.ok(worker.start())
  const first = await f.request('worker')
  assert.ok(peer.start())
  await worker.guide('first instruction')
  first.resolve('draft')
  const other = await f.request('peer')
  assert.deepEqual(f.order(), ['worker', 'peer'])
  other.resolve('finished')
  const second = await f.request('worker', 1)
  assert.match(second.prompt, /first instruction/)
  assert.match(second.prompt, /draft/)
  await worker.guide('second instruction')
  second.resolve('revised draft')
  await until(() => f.settled.includes('worker'))
  assert.deepEqual(f.suspended, ['worker'])
  assert.deepEqual(f.order(), ['worker', 'peer', 'worker'])
  const partial = await worker.load()
  assert.equal(partial.runtimeControl.status, 'partial')
  assert.equal(partial.members[0].lastError, 'Codex guidance limit exceeded')
  assert.equal(partial.tasks[0].attemptId, worker.attempt)
  assert.equal(partial.tasks[0].status, 'in_progress')
  assert.equal((await worker.unread()).length, 2)

  partial.runtimeControl = initialRunningRuntimeControl()
  await writeTeam(worker.root, partial)
  assert.ok(worker.start())
  const resumed = await f.request('worker', 2)
  assert.match(resumed.prompt, /first instruction/)
  assert.match(resumed.prompt, /second instruction/)
  assert.match(resumed.prompt, /revised draft/)
  resumed.resolve('final')
  await until(() => !worker.running())
  assert.equal((await worker.load()).tasks[0].output, 'final')
  assert.deepEqual(await worker.unread(), [])
})

test('owner can allow more than 32 slots and more than eight guidance turns', async t => {
  const f = await fixture(t, 33, a => ({
    ceilings: { maxTurns: 10 }, workspaces: [{ path: a, defaults: { maxTurns: 9 } }],
  }))
  const [worker] = await f.create(f.a, 'team', ['worker'])
  assert.ok(worker.start())
  for (let turn = 0; turn < 9; turn++) {
    const next = await f.request('worker', turn)
    if (turn < 8) await worker.guide('update ' + turn)
    next.resolve('result ' + turn)
  }
  await until(() => !worker.running())
  assert.equal((await worker.load()).tasks[0].output, 'result 8')
  assert.deepEqual(await worker.unread(), [])
})

test('queued requests recheck owner limits and workspace model permissions without blocking peers', async t => {
  const f = await fixture(t, 1, a => ({
    defaults: { timeoutMs: 30000 },
    ceilings: { timeoutMs: 120000 },
    workspaces: [{ path: a, models: ['model', 'alternate'], ceilings: { timeoutMs: 90000 } }],
  }))
  const [first, last] = await f.create(f.b, 'other', ['first', 'last'])
  const [over, denied] = await f.create(f.a, 'team', ['over', 'denied'], undefined, {
    over: { timeoutMs: 80000 }, denied: { model: 'alternate' },
  })
  assert.ok(first.start())
  const active = await f.request('first')
  for (const job of [over, denied, last]) assert.ok(job.start())
  const rule = f.policy.execution.workspaces[0]
  rule.ceilings.timeoutMs = 60000
  rule.models = ['model']
  active.resolve('done')
  const final = await f.request('last')
  final.resolve('done')
  await until(() => f.settled.length === 4)
  assert.deepEqual(f.order(), ['first', 'last'])
  assert.deepEqual((await over.load()).tasks.map(task => task.status), ['failed', 'failed'])
})

test('a reduced cap honors the oldest reservation before any new invocation', async t=>{
  const f=await fixture(t,3,()=>({ceilings:{maxConcurrency:3}}))
  const workers=await f.create(f.a,'team',['first','second','third'])
  for (const job of workers) assert.ok(job.start())
  f.policy.execution.ceilings.maxConcurrency=1
  for (const [i,name] of ['first','second','third'].entries()) {
    const entry=await until(()=>f.order()[i]);assert.equal(entry,name)
    const request=await f.request(name)
    assert.equal(f.order().length,i+1);request.resolve('done')
  }
  await until(()=>f.settled.length===3)
})
