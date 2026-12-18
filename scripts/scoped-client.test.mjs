import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { pendingLimitEdits, stagedLimits, validLimit } from '../lib/client/execution-limits.js'
import { en, zh } from '../lib/client/locales.js'
import {
  reapplyStagedMemberDraft, stagedMemberDraft, stagedMemberUpdate, switchStagedBackend,
} from '../lib/client/team-running.js'

const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = 'export const Modal = () => null, Menu = () => null'
    if (source === undefined) return next(specifier, context)
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
  },
})
const { TeamSection } = await import('../lib/client/ActivityPanel.js')
const { CodexMemberFields } = await import('../lib/client/CodexMemberFields.js')
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
hook.deregister()

function render(component, props, locale = en) {
  const t = (key, params = {}) => locale[key].replace(/\{(\w+)\}/g, (_, name) => String(params[name]))
  return renderToStaticMarkup(React.createElement(component, { ...props, t }))
}

const dsh = {
  name: 'Planner', id: 'child', role: 'Plan', provider: 'local', model: 'registered',
  status: 'idle', activity: 'idle', currentTask: '', done: 0, total: 0, progress: 0, unread: 0,
}
const cli = {
  ...dsh, name: 'Reviewer', id: '', backend: 'codex', provider: 'codex', model: 'cli',
  timeoutMs: 45000, effectiveTimeoutMs: 45000,
}
const team = {
  teamId: 'mixed', name: 'Mixed', workspace: 'example', captainSessionId: 'lead', phase: 'staged',
  members: [cli, dsh], messageCount: 0, captainInbox: [],
  tasks: [{ id: 't1', assignee: cli.name, subject: 'Review', status: 'pending', state: 'open', dependencies: [], depth: 0 }],
  limits: { maxMembers: 5, maxTurns: 7 },
  effectiveLimits: { maxMembers: 5, maxConcurrency: 2, timeoutMs: 30000, maxTurns: 7 },
  limitCeilings: { maxMembers: 8, maxConcurrency: 4, timeoutMs: 60000, maxTurns: 12 },
}

test('limit replacement preserves untouched overrides, drops cleared keys and tracks pending edits until refresh', () => {
  assert.deepEqual(stagedLimits(team, {}), { limits: team.limits, dirty: false, valid: true })
  const edits = { maxTurns: null, maxConcurrency: 3 }
  const next = stagedLimits(team, edits)
  assert.deepEqual(next, { limits: { maxMembers: 5, maxConcurrency: 3 }, dirty: true, valid: true })
  const refreshed = { ...team, limits: { ...next.limits, maxMembers: 6 } }
  assert.deepEqual(stagedLimits(refreshed, edits), { limits: refreshed.limits, dirty: false, valid: true })
  const remaining = pendingLimitEdits(refreshed.limits, { ...edits, timeoutMs: 20000 })
  assert.deepEqual(remaining, { timeoutMs: 20000 })
  assert.deepEqual(stagedLimits(team, remaining).limits, { ...team.limits, timeoutMs: 20000 })
  assert.deepEqual(stagedLimits(team, { maxMembers: null, maxTurns: null }).limits, {})
  assert.equal(stagedLimits(team, { timeoutMs: team.effectiveLimits.timeoutMs }).dirty, true)
  assert.deepEqual(stagedLimits({ members: [] }, {}), { limits: {}, dirty: false, valid: true })
})

test('limits count both backends and enforce safe integers and inclusive scope ceilings', () => {
  assert.equal(stagedLimits(team, { maxMembers: 1 }).valid, false)
  assert.equal(stagedLimits(team, { maxMembers: 2 }).valid, true)
  assert.equal(stagedLimits(team, team.limitCeilings).valid, true)
  for (const [key, ceiling] of Object.entries(team.limitCeilings)) {
    const invalid = stagedLimits(team, { [key]: ceiling + 1 })
    assert.equal(invalid.dirty, true)
    assert.equal(invalid.valid, false)
  }
  for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(validLimit(value), false)
  }
  assert.equal(validLimit(undefined, 100), true)
})

test('Codex timeouts use numeric overrides, explicit null resets and no DSH payload fields', () => {
  const base = stagedMemberDraft(cli)
  const inherited = stagedMemberDraft({ ...cli, timeoutMs: undefined })
  assert.equal(base.timeoutMs, 45000)
  assert.ok(!('timeoutMs' in inherited))
  assert.equal(stagedMemberUpdate(base, inherited).timeoutMs, 45000)
  assert.equal(stagedMemberUpdate(inherited, base).timeoutMs, null)
  assert.ok(!('timeoutMs' in stagedMemberUpdate(inherited, inherited)))
  const switched = switchStagedBackend(base, 'dsh', base)
  assert.ok(!('timeoutMs' in switched))
  assert.ok(!('timeoutMs' in stagedMemberDraft({ ...dsh, timeoutMs: 45000 })))
  assert.ok(!('timeoutMs' in stagedMemberUpdate({ ...switched, timeoutMs: 45000 }, base)))
  assert.equal(switchStagedBackend(switched, 'codex', base).timeoutMs, 45000)
  assert.ok(!('timeoutMs' in switchStagedBackend(switched, 'codex', switched)))
})

test('three-way member edits preserve local timeout resets and pick up untouched remote overrides', () => {
  const base = stagedMemberDraft(cli)
  const latest = { ...base, timeoutMs: 50000, model: 'new-model' }
  const reset = reapplyStagedMemberDraft(base, { ...base, timeoutMs: undefined }, latest)
  assert.equal(reset.model, latest.model)
  assert.equal(stagedMemberUpdate(reset, latest).timeoutMs, null)
  assert.equal(reapplyStagedMemberDraft(base, { ...base, role: 'Editor' }, latest).timeoutMs, 50000)
  const switched = reapplyStagedMemberDraft(base, { ...base, role: 'Editor' }, stagedMemberDraft(dsh))
  assert.ok(!('timeoutMs' in switched))
})

test('only editable staged plans offer bilingual overrides, effective values and ceilings', () => {
  const props = { team, onContinuePlanning() {}, onDiscarded() {} }
  for (const locale of [en, zh]) {
    const html = render(TeamSection, props, locale)
    assert.match(html, /data-plan-limits/)
    for (const [key, ceiling] of Object.entries(team.limitCeilings)) {
      const input = html.match(/<input[^>]*>/g).find((tag) => tag.includes('name="' + key + '"'))
      assert.match(input, /type="number"/)
      assert.ok(input.includes('max="' + ceiling + '"'))
      assert.ok(input.includes('value="' + (team.limits[key] ?? '') + '"'))
      assert.ok(html.includes(locale['limits.' + key]))
      assert.ok(html.includes(locale['limits.effective'].replace('{value}', team.effectiveLimits[key])))
      assert.ok(html.includes(locale['limits.ceiling'].replace('{value}', ceiling)))
    }
  }
  assert.doesNotMatch(render(TeamSection, { ...props, readOnly: true }), /data-plan-limits/)
  assert.doesNotMatch(render(TeamSection, { ...props, historic: true }), /data-plan-limits/)
  const fields = render(CodexMemberFields, {
    draft: stagedMemberDraft(cli), effectiveTimeoutMs: cli.effectiveTimeoutMs, timeoutCeiling: team.limitCeilings.timeoutMs,
  })
  const timeout = fields.match(/<input[^>]*name="timeoutMs"[^>]*>/)[0]
  assert.match(timeout, /max="60000"/)
  assert.match(timeout, /value="45000"/)
})

test('running views display effective limits and each Codex timeout without exposing a plan editor', () => {
  const member = { ...cli, timeoutMs: undefined, effectiveTimeoutMs: 23000 }
  const running = { ...team, members: [member, { ...dsh, effectiveTimeoutMs: 99999 }], phase: 'running' }
  const props = { team: running, workspace: true, readOnly: true }
  const html = render(TeamSection, props)
  assert.match(html, /data-effective-limits/)
  assert.doesNotMatch(html, /data-plan-limits|Timeout 99999 ms/)
  for (const [key, value] of Object.entries(team.effectiveLimits)) {
    assert.ok(html.includes(en['limits.' + key] + ' <b>' + value + '</b>'))
  }
  assert.match(html, /Timeout 23000 ms/)
  assert.match(render(MemberInspector, { ...props, member }), /Timeout 23000 ms/)
  const legacy = { ...running, members: [dsh], limits: undefined, effectiveLimits: undefined, limitCeilings: undefined }
  assert.doesNotMatch(render(TeamSection, { ...props, team: legacy }), /data-effective-limits|Timeout \d+ ms/)
})
