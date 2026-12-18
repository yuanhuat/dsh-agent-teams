import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { Config } from '../lib/index.js'
import { resolveLimits, validateExecutionConfig, parseLimits } from '../lib/execution-limits.js'
import { assembleTeamSnapshot } from '../lib/snapshot.js'
import { codexRoute } from '../lib/codex-runtime.js'

async function paths(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'execution-policy-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const primary = join(root, 'project'), other = join(root, 'project-suffix'), link = join(root, 'alias')
  await mkdir(primary); await mkdir(other); await symlink(primary, link, 'junction')
  return { root, primary, other, link }
}

test('real plugin schema distinguishes inheritance from explicit owner limits', async t => {
  const { primary, other, link } = await paths(t)
  const legacy = Config({})
  assert.deepEqual(resolveLimits(legacy, primary).effective, {
    maxMembers: 8, maxConcurrency: 2, timeoutMs: 900000, maxTurns: 8,
  })
  const policy = Config({
    maxMembers: 50,
    codex: { enabled: true, models: ['model1','model2'], efforts: ['high','low'], writableWorkspaces: [primary] },
    execution: {
      defaults: { maxConcurrency: 6, maxTurns: 15 },
      ceilings: { maxConcurrency: 48, maxTurns: 24, timeoutMs: 3600000 },
      workspaces: [{ path: primary, ceilings: { maxConcurrency: 2 }, defaults: { timeoutMs: 2700000 },
        writable: false, models: ['model2'], efforts: ['low'] }],
    },
  })
  validateExecutionConfig(policy)
  const a = resolveLimits(policy, primary), sibling = resolveLimits(policy, other)
  assert.deepEqual(a.effective, { maxMembers: 50, maxConcurrency: 2, timeoutMs: 2700000, maxTurns: 15 })
  assert.deepEqual(a, resolveLimits(policy, link))
  assert.equal(sibling.effective.maxConcurrency,6)
  assert.equal(sibling.effective.timeoutMs,900000)
  assert.equal(resolveLimits(policy, other, { maxConcurrency: 45 }).effective.maxConcurrency,45)
  assert.throws(() => resolveLimits(policy, link, { maxConcurrency: 3 }), /maxConcurrency/)
  assert.throws(() => resolveLimits(policy, primary, {}, 3600001), /timeoutMs/)
  assert.equal(codexRoute(a.codex, {backend:'codex'}, primary).model, 'model2')
  assert.equal(codexRoute(a.codex, {backend:'codex'}, primary).reasoningEffort, 'low')
  assert.throws(() => codexRoute(a.codex, {backend:'codex',sandbox:'workspace-write'},primary), /write/)
  assert.deepEqual(sibling.codex.models,['model1','model2'])
})

test('fail closed on unsafe numbers, unknown fields or workspace escalation', async t => {
  const { primary, link } = await paths(t)
  for (const x of [null, [], 'all', {models:['x']}, {maxTurns:-1}, {timeoutMs:2147483648}, {maxConcurrency:Infinity}, {maxMembers:1.5}]) {
    assert.throws(() => parseLimits(x))
  }
  const validate = (...workspaces) => validateExecutionConfig({
    codex: {enabled:true,models:['a'],efforts:['medium']}, execution:{workspaces},
  })
  for (const overrides of [{writable:true},{models:['b']},{efforts:['high']},{ceilings:{maxConcurrency:3}},{defaults:{maxMembers:9}}]) {
    assert.throws(() => validate({path:primary,...overrides}))
  }
  assert.throws(() => validate({path:primary},{path:primary}),/Duplicate/)
  assert.throws(() => validate({path:link}),/real path/)
  assert.throws(() => validate({path:'relative'}),/absolute/)
})

test('snapshot uses the workspace path, never the display title, and remains readable under tighter owner policy', async t => {
  const {primary} = await paths(t)
  const policy = {codex:{enabled:true,models:['a']},execution:{workspaces:[{path:primary,ceilings:{timeoutMs:20000,maxTurns:4}}]}}
  const team = {id:'team', name:'team',phase:'staged',captainSessionId:'leader',createdAt:1,taskSeq:0,
    limits:{maxTurns:6},members:[{name:'reader',backend:'codex',provider:'codex',model:'a',id:'',joinedAt:1,status:'idle',timeoutMs:15000}],tasks:[]}
  const ctx = { agents:{get:()=>undefined},logger:{warn(){}},effect: setup => t.after(setup()) }
  const snap = await assembleTeamSnapshot(ctx,join(primary,'.agent-teams'),'display title',team,{workspacePath:primary,executionConfig:policy})
  assert.equal(snap.limitCeilings.maxTurns,4)
  assert.deepEqual(snap.limitsExceeded,['maxTurns'])
  assert.equal(snap.members[0].effectiveTimeoutMs,15000)
  assert.equal(snap.effectiveLimits.timeoutMs,20000)
  assert.throws(() => resolveLimits(policy,primary,team.limits),/maxTurns/)
})
