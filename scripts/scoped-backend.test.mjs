import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readTeam, writeTeam } from '../lib/state.js'

const runner = 'data:text/javascript,' + encodeURIComponent(`
  export const requests = []
  export function runCodex(args) {
    return new Promise((resolve, reject) => {
      requests.push({
        ...args,
        finish: () => resolve(JSON.stringify({ status: 'completed', output: 'done' })),
      })
      if (args.signal.aborted) reject(new Error('Codex aborted'))
      else args.signal.addEventListener('abort', () => reject(new Error('Codex aborted')), { once: true })
    })
  }
`)
const { requests } = await import(runner)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './codex-runner.js') return { url: runner, shortCircuit: true }
    return next(specifier, context)
  },
})
const { registerAgentTeamsTools } = await import('../lib/tools.js').finally(() => hooks.deregister())
const { planFingerprint } = await import('../lib/codex-runtime.js')

const model = 'codex-fixture'
const worker = { name: 'cli', backend: 'codex', model, reasoning_effort: 'high' }
const dshWorker = { name: 'harness', backend: 'dsh', model: 'dsh-model' }
const task = (subject, assignee = worker.name) => ({ id: subject, subject, assignee })
const plan = (members = [worker], tasks = []) => ({ members, tasks })
const ceilings = { maxMembers: 6, maxConcurrency: 3, timeoutMs: 60_000, maxTurns: 6 }
const legacyTimeout = 12_000
const globalTimeout = 18_000
const workspaceTimeout = 24_000
const workspaceCeiling = 48_000
const legacyCodex = {
  enabled: true, models: [model, 'global-model'], efforts: ['high', 'medium'],
  maxConcurrency: 1, timeoutMs: legacyTimeout,
}

async function until(probe, description) {
  const end = Date.now() + 3000
  do {
    const value = await probe()
    if (value) return value
    await delay(15)
  } while (Date.now() < end)
  assert.fail('Timed out waiting for ' + description)
}

function running(subject) {
  return until(() => requests.find(request => request.prompt.includes(subject)), subject)
}

async function assertRequestCount(count) {
  // Allow already-dispatched jobs to reach the runner through the state lock.
  await delay(75)
  assert.equal(requests.length, count)
}

async function mount(t, configure = () => ({})) {
  requests.length = 0
  const root = await mkdtemp(join(tmpdir(), 'agent-teams-scoped-'))
  const disposers = []
  t.after(async () => {
    try {
      for (const dispose of disposers.reverse()) await dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const fixtureRoot = await realpath(root)
  const workspace = join(fixtureRoot, 'primary')
  const otherWorkspace = join(fixtureRoot, 'other')
  const thirdWorkspace = join(fixtureRoot, 'third')
  await Promise.all([workspace, otherWorkspace, thirdWorkspace].map(path => mkdir(path)))

  const agents = new Map()
  const defs = new Map()
  const runtime = registerAgentTeamsTools({
    on: () => () => {},
    effect(setup) {
      const dispose = setup()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { warn() {}, debug() {} },
    agents: { get: id => agents.get(id) },
    tools: { register: def => defs.set(def.name, def) },
    llm: { listModels: async () => [{ id: 'dsh-model' }], resolveCallConfig: async config => config },
    subagents: {
      followup: async () => {},
      registerContinuableSetup: () => () => {},
      getProvider() { throw new Error('unexpected Harness child') },
    },
  }, {
    stateDir: '.agent-teams',
    maxMembers: 2,
    memberProvider: 'spawn',
    profiles: {},
    toolPolicies: {},
    codex: legacyCodex,
    ...configure(workspace),
  })

  const tool = name => defs.get('agent_teams_' + name)
  function team(teamId, cwd = workspace) {
    const options = { provider: 'fake', model: 'dsh-model' }
    const id = basename(fixtureRoot) + '-' + teamId
    const captain = {
      id, status: 'idle', options,
      steer() {},
      cancel() {},
      session: {
        id, header: { cwd, seedLength: 0 }, events: [], inheritedEventCount: 0,
        append(type, data) { this.events.push({ type, data }) },
        requestHeader: () => ({ config: options }),
      },
    }
    agents.set(id, captain)
    const stateRoot = join(cwd, '.agent-teams')
    const invoke = (name, args) => tool(name).execute(args, { agent: captain, signal: new AbortController().signal })
    const load = () => readTeam(stateRoot, teamId)
    const updatePlan = mutation => runtime.updateStagedPlan(captain, teamId, mutation)
    return {
      invoke, load, stateRoot, updatePlan,
      create: args => invoke('create', { name: teamId, approval: 'required', ...args }),
      updateLimits: limits => updatePlan({ action: 'update_limits', limits }),
      approve: async () => runtime.approveStagedTeam(captain, teamId, undefined, planFingerprint(await load())),
      completed: () => until(async () => (await load()).tasks.every(item => item.status === 'completed'), teamId + ' completion'),
    }
  }
  return { team, tool, otherWorkspace, thirdWorkspace }
}

function scoped(workspace) {
  return {
    defaults: { timeoutMs: globalTimeout },
    ceilings,
    workspaces: [{
      path: workspace,
      defaults: { timeoutMs: workspaceTimeout },
      ceilings: { timeoutMs: workspaceCeiling },
      models: [model], efforts: ['high'], writable: false,
    }],
  }
}

test('profile creation passes team and member timeouts to Codex and bounds guidance turns', async t => {
  const fixture = await mount(t, workspace => ({
    execution: scoped(workspace),
    profiles: {
      audit: plan(
        [worker, { ...worker, name: 'profile-override', timeoutMs: 38_000 }],
        [task('profile-inherited'), {
          ...task('profile-custom', 'profile-override'), dependencies: ['profile-inherited'],
        }],
      ),
    },
  }))
  const team = fixture.team('profile')
  await team.create({ profile: 'audit', limits: { timeoutMs: 28_000, maxTurns: 2 } })
  assert.equal((await team.load()).profile.name, 'audit')
  assert.equal(requests.length, 0)
  await team.approve()

  const inherited = await running('profile-inherited')
  assert.equal(inherited.timeoutMs, 28_000)
  inherited.finish()
  const override = await running('profile-custom')
  assert.equal(override.timeoutMs, 38_000)
  await team.invoke('send_message', { to: 'profile-override', content: 'First clarification' })
  override.finish()

  const continuation = await until(() => requests[2], 'the first guidance continuation')
  assert.match(continuation.prompt, /First clarification/)
  assert.equal(continuation.timeoutMs, 38_000)
  await team.invoke('send_message', { to: 'profile-override', content: 'Second clarification' })
  continuation.finish()
  await until(async () => (await team.load()).runtimeControl?.status === 'partial', 'the guidance limit')
  assert.equal(requests.length, 3)
})

test('inline limits and staged edits govern the roster and actual task dispatch', async t => {
  const fixture = await mount(t, workspace => ({
    execution: scoped(workspace),
    codex: { ...legacyCodex, maxConcurrency: 2 },
  }))
  const createParams = fixture.tool('create').parameters.properties
  for (const field of ['maxMembers', 'maxConcurrency', 'timeoutMs', 'maxTurns']) {
    assert.ok(createParams.limits.properties[field], 'create limits.' + field)
  }
  assert.ok(createParams.plan.properties.members.items.properties.timeoutMs)
  assert.ok(fixture.tool('add_member').parameters.properties.timeoutMs)
  assert.ok(fixture.tool('edit_plan').parameters.properties.operations.items.properties.timeoutMs)

  const team = fixture.team('inline')
  const limits = { maxMembers: 3, maxConcurrency: 2 }
  await team.create({
    limits,
    plan: plan([worker, { ...worker, name: 'inline-override', timeoutMs: 32_000 }], [
      task('inline-inherited'), task('inline-custom', 'inline-override'),
    ]),
  })
  assert.equal((await team.load()).limits.maxConcurrency, 2)
  await team.invoke('add_member', { ...worker, name: 'added', timeoutMs: 35_000 })
  assert.equal((await team.load()).members.find(member => member.name === 'added').timeoutMs, 35_000)
  await assert.rejects(team.invoke('add_member', dshWorker), /maxMembers|member cap|member limit/i)
  await assert.rejects(team.updateLimits({ ...limits, maxMembers: 2 }), /roster|members/i)
  assert.equal((await team.load()).limits.maxMembers, 3)

  await team.updateLimits({ ...limits, maxConcurrency: 1 })
  const edit = { operations: [{ action: 'update_member', member_name: 'added', timeoutMs: 40_000 }] }
  await team.invoke('edit_plan', edit)
  assert.equal((await team.load()).members.find(member => member.name === 'added').timeoutMs, 40_000)
  await team.updatePlan({
    action: 'update_member', memberName: 'added', provider: 'codex', model, reasoningEffort: 'high', timeoutMs: 42_000,
  })
  await team.invoke('create_task', { subject: 'created-task', assignee: 'added' })
  assert.equal(requests.length, 0)
  await team.approve()
  await assert.rejects(team.updateLimits(limits), /running|staged/i)
  await assert.rejects(team.invoke('edit_plan', edit), /running|staged/i)

  const first = await until(() => requests[0], 'the first inline task')
  await assertRequestCount(1)
  first.finish()
  const second = await until(() => requests[1], 'the second inline task')
  second.finish()
  const third = await until(() => requests[2], 'the third inline task')
  third.finish()
  await team.completed()
  for (const [subject, timeout] of [
    ['inline-inherited', workspaceTimeout], ['inline-custom', 32_000], ['created-task', 42_000],
  ]) {
    assert.equal((await running(subject)).timeoutMs, timeout, subject)
  }
})

test('scoped ceilings and Codex allowlists reject invalid or escalating requests', async t => {
  const fixture = await mount(t, workspace => ({
    execution: scoped(workspace),
    profiles: { mixed: plan([worker, dshWorker], [task('mixed-codex')]) },
  }))
  const team = fixture.team('validation')
  for (const [field, value] of Object.entries({ maxMembers: 0, maxConcurrency: 1.5, timeoutMs: 0, maxTurns: 0 })) {
    await assert.rejects(team.create({ limits: { [field]: value } }), new RegExp(field, 'i'))
  }
  await assert.rejects(team.create({ limits: { maxTurns: 7 } }), /maxTurns/i)
  await assert.rejects(team.create({ limits: { timeoutMs: workspaceCeiling + 1 } }), /timeoutMs/i)
  await assert.rejects(team.create({ profile: 'mixed', limits: { maxMembers: 1 } }), /maxMembers|member cap|member limit/i)
  await assert.rejects(team.create({ plan: plan([worker, dshWorker]), limits: { maxMembers: 1 } }), /maxMembers|member cap|member limit/i)
  assert.equal(await team.load(), undefined)

  await team.create({ profile: 'mixed', limits: { maxMembers: 3 } })
  await assert.rejects(team.invoke('add_member', { ...worker, name: 'late', timeoutMs: workspaceCeiling + 1 }), /timeoutMs/i)
  await assert.rejects(team.invoke('edit_plan', {
    operations: [{ action: 'update_member', member_name: worker.name, timeoutMs: workspaceCeiling + 1 }],
  }), /timeoutMs/i)
  await assert.rejects(team.invoke('add_member', { ...dshWorker, name: 'late', timeoutMs: 20_000 }), /Codex|timeoutMs/i)
  await assert.rejects(team.invoke('add_member', { ...worker, name: 'late', model: 'global-model' }), /model/i)
  await assert.rejects(team.invoke('add_member', { ...worker, name: 'late', model: dshWorker.model }), /model/i)
  await assert.rejects(team.invoke('add_member', { ...worker, name: 'late', reasoning_effort: 'medium' }), /effort/i)
  await assert.rejects(team.invoke('add_member', { ...worker, name: 'late', sandbox: 'workspace-write' }), /writ|sandbox/i)
  assert.deepEqual((await team.load()).members.map(member => member.model), [model, dshWorker.model])
  await team.approve()
  const request = await running('mixed-codex')
  assert.equal(request.model, model)
  assert.equal(request.sandbox, 'read-only')
  request.finish()
  await team.completed()
})

test('legacy records inherit the legacy timeout and share the plugin concurrency cap', async t => {
  const fixture = await mount(t)
  const first = fixture.team('legacy-first')
  const second = fixture.team('legacy-second')
  for (const [field, value] of Object.entries({ maxMembers: 3, maxConcurrency: 2, timeoutMs: legacyTimeout + 1 })) {
    await assert.rejects(first.create({ limits: { [field]: value } }), new RegExp(field, 'i'))
  }
  await first.create({ plan: plan([worker], [task('legacy-alpha')]) })
  await second.create({ plan: plan([worker], [task('legacy-beta')]) })
  const oldTeam = await first.load()
  delete oldTeam.limits
  delete oldTeam.members[0].timeoutMs
  await writeTeam(first.stateRoot, oldTeam)

  await first.approve()
  const alpha = await running('legacy-alpha')
  await second.approve()
  await assertRequestCount(1)
  assert.equal(alpha.timeoutMs, legacyTimeout)
  alpha.finish()
  const beta = await running('legacy-beta')
  assert.equal(beta.timeoutMs, legacyTimeout)
  beta.finish()
  await Promise.all([first.completed(), second.completed()])
})

test('workspace and global aggregate caps coexist with the legacy per-team concurrency default', async t => {
  const fixture = await mount(t, workspace => ({
    execution: {
      defaults: { timeoutMs: globalTimeout },
      ceilings: { ...ceilings, maxConcurrency: 2 },
      workspaces: [{ path: workspace, ceilings: { maxConcurrency: 1 } }],
    },
  }))
  const first = fixture.team('first')
  const second = fixture.team('second')
  const other = fixture.team('other', fixture.otherWorkspace)
  const third = fixture.team('third', fixture.thirdWorkspace)
  await first.create({ plan: plan([worker], [task('scoped-first')]) })
  await second.create({ plan: plan([worker], [task('scoped-second')]) })
  await other.create({ plan: plan(
    [worker, { ...worker, name: 'peer' }], [task('other-first'), task('other-second', 'peer')],
  ) })
  await third.create({ plan: plan([worker], [task('third-workspace')]) })

  await first.approve()
  const initial = await running('scoped-first')
  await second.approve()
  await assertRequestCount(1)
  initial.finish()
  const scopedPeer = await running('scoped-second')

  await other.approve()
  const otherFirst = await until(() => requests[2], 'a worker in the second workspace')
  assert.equal(otherFirst.timeoutMs, globalTimeout)
  await third.approve()
  await assertRequestCount(3)
  scopedPeer.finish()
  const independent = await running('third-workspace')
  assert.equal(requests.length, 4)
  independent.finish()
  await third.completed()
  await assertRequestCount(4)
  otherFirst.finish()
  const otherSecond = await until(() => requests[4], 'the second worker on the same team')
  otherSecond.finish()
  await Promise.all([first.completed(), second.completed(), other.completed()])
})

test('two Web editors cannot overwrite each other and resets restore owner defaults', async t => {
  const f = await mount(t, workspace => ({execution:scoped(workspace)}))
  const team = f.team('tabs')
  await team.create({limits:{maxTurns:2},plan:plan([{...worker,timeoutMs:38000}],[task('inspect')])})
  const prior = planFingerprint(await team.load())
  await team.updatePlan({action:'update_limits',limits:{timeoutMs:32000},expectedPlan:prior})
  await assert.rejects(team.updatePlan({action:'update_limits',limits:{maxTurns:1},expectedPlan:prior}),/Plan changed/)
  assert.deepEqual((await team.load()).limits,{timeoutMs:32000})
  await team.updatePlan({action:'update_member',memberName:worker.name,provider:'codex',model,timeoutMs:null})
  await team.updateLimits({})
  assert.equal((await team.load()).members[0].timeoutMs,undefined)
  await team.approve()
  const request = await running('inspect')
  assert.equal(request.timeoutMs,workspaceTimeout)
  request.finish(); await team.completed()
})

test('owner reduction clamps persisted settings but leaves independent DSH additions possible',async t=>{
  let policy
  const f=await mount(t,workspace=>({execution:policy=scoped(workspace)}))
  const team=f.team('legacy-owner-change')
  await team.create({limits:{timeoutMs:40000},plan:plan([{...worker,timeoutMs:45000}],[task('before')])})
  await team.approve()
  const first=await running('before');first.finish();await team.completed()
  policy.workspaces[0].ceilings.timeoutMs=30000
  await team.invoke('add_member',dshWorker)
  await team.invoke('create_task',{subject:'after',assignee:worker.name})
  const second=await running('after');assert.equal(second.timeoutMs,30000)
  second.finish();await team.completed()
  assert.equal((await team.load()).limits.timeoutMs,40000)
})

test('named template limits seed the team and explicit fields win',async t=>{
  const f = await mount(t, workspace=>({execution:scoped(workspace),profiles:{ inspect:{
    ...plan([worker],[task('templated')]), limits:{maxMembers:5,timeoutMs:29000,maxTurns:3},
  }}}))
  const team = f.team('template-limits')
  await team.create({profile:'inspect',limits:{maxTurns:2}})
  assert.deepEqual((await team.load()).limits,{maxMembers:5,timeoutMs:29000,maxTurns:2})
  await team.approve();const request=await running('templated')
  assert.equal(request.timeoutMs,29000);request.finish();await team.completed()
})

for (const first of ['limits','member']) test('Web can repair stale staged overrides one field at a time: '+first, async t=>{
  let policy
  const f=await mount(t, workspace=>({execution:policy=scoped(workspace)}))
  const team=f.team('stale-'+first)
  await team.create({limits:{timeoutMs:40000},plan:plan([{...worker,timeoutMs:45000}],[task('stale-test')])})
  policy.workspaces[0].ceilings.timeoutMs=30000
  const resetMember = () => team.updatePlan({action:'update_member',memberName:worker.name,provider:'codex',model,timeoutMs:null})
  const resetTeam = () => team.updateLimits({})
  await assert.rejects(team.approve(), /timeoutMs/)
  await assert.rejects(team.updateLimits({timeoutMs:39000}), /timeoutMs/)
  await (first==='limits' ? resetTeam() : resetMember())
  await assert.rejects(team.approve(), /timeoutMs/)
  await (first==='limits' ? resetMember() : resetTeam())
  await team.approve()
  const request=await running('stale-test');assert.equal(request.timeoutMs,workspaceTimeout)
  request.finish();await team.completed()
})
