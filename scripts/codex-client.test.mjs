import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en } from '../lib/client/locales.js'
import { parseAgentTeamsCreateResult } from '../lib/client/agent-teams-card-definition.js'
import {
  dshModelMembers, isTeamRunning, reapplyStagedMemberDraft, stagedMemberDraft, switchStagedBackend,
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
const { TeamSection, stagedModelDirectory } = await import('../lib/client/ActivityPanel.js')
const { CodexMemberFields } = await import('../lib/client/CodexMemberFields.js')
const { StagingPlanEditor } = await import('../lib/client/StagingPlanEditor.js')
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
const { RuntimeControls } = await import('../lib/client/RuntimeControls.js')
hook.deregister()

const t = (key, params = {}) => en[key].replace(/\{(\w+)\}/g, (_, name) => String(params[name]))
const render = (component, props) => renderToStaticMarkup(React.createElement(component, { ...props, t }))
const dsh = {
  id: 'child', name: 'Developer', role: 'Engineer', provider: 'local', model: 'registered',
  status: 'idle', activity: 'idle', currentTask: '', done: 0, total: 0, progress: 0, unread: 0,
}
const cli = {
  ...dsh, id: '', name: 'Auditor', backend: 'codex', provider: 'codex', model: 'custom-model',
  reasoningEffort: 'high', activity: 'working', status: 'working', currentTask: 't1', total: 1,
}
const team = {
  teamId: 'mixed', name: 'Mixed', workspace: 'example', captainSessionId: 'lead', phase: 'running',
  members: [cli, dsh], messageCount: 0, captainInbox: [],
  tasks: [{ id: 't1', assignee: cli.name, subject: 'Check', status: 'in_progress', state: 'running', dependencies: [], depth: 0 }],
}

test('staged route changes clear incompatible selections and round-trip explicit CLI settings', () => {
  const base = stagedMemberDraft(dsh)
  assert.equal(base.backend, 'dsh')
  assert.ok(!('sandbox' in base))
  const fresh = switchStagedBackend(base, 'codex', base)
  assert.deepEqual(fresh, {
    backend: 'codex', sandbox: 'read-only', provider: 'codex', model: '', reasoningEffort: '',
    role: dsh.role, executionPrompt: '',
  })
  const draft = { ...fresh, model: 'custom-model', reasoningEffort: 'high', sandbox: 'workspace-write' }
  assert.deepEqual(stagedMemberDraft({ ...cli, sandbox: 'workspace-write' }), draft)
  assert.deepEqual(switchStagedBackend(draft, 'dsh', base), base)
  const reset = switchStagedBackend(draft, 'dsh', draft)
  assert.equal(reset.model, '')
  assert.equal(reset.provider, '')
  assert.ok(!('sandbox' in reset))
  const revised = { ...base, role: 'Lead engineer', model: 'alternate' }
  assert.deepEqual(reapplyStagedMemberDraft(base, draft, revised), { ...draft, role: revised.role })
  assert.deepEqual(reapplyStagedMemberDraft(base, { ...base, role: 'Tester' }, draft), { ...draft, role: 'Tester' })
  assert.deepEqual(reapplyStagedMemberDraft(fresh, { ...fresh, sandbox: 'workspace-write' },
    { ...fresh, model: draft.model, reasoningEffort: 'high' }), draft)
})

test('CLI fields use plain model and effort values and explain server gating', () => {
  const html = render(CodexMemberFields, { draft: stagedMemberDraft(cli), onChange() {} })
  assert.match(html, /name="sandbox"/)
  assert.match(html, /value="read-only" selected/)
  assert.match(html, /value="workspace-write"/)
  assert.match(html, /name="model"[^>]*value="custom-model"/)
  assert.match(html, /name="reasoningEffort"[^>]*value="high"/)
  assert.ok(html.includes(en['plan.member.codexGate']))
})

test('catalog batch controls only select DSH members, including legacy members', () => {
  const other = { ...dsh, name: 'Other', backend: 'dsh', provider: 'codex' }
  const members = [cli, dsh, other]
  assert.deepEqual(dshModelMembers([...members, { ...dsh, status: 'removed' }]), [dsh, other])
  const modelDirectory = { store: { subscribe: () => () => {}, getSnapshot: () => ({ groups: [], failures: [], status: 'ready' }) } }
  const html = render(StagingPlanEditor, { team: { ...team, phase: 'staged', members }, modelDirectory })
  assert.ok(html.includes('Codex CLI · read-only · custom-model · high'))
  assert.match(html, /data-plan-member-select="Developer"/)
  assert.match(html, /data-plan-member-select="Other"/)
  assert.doesNotMatch(html, /data-plan-member-select="Auditor"/)
  const onlyCli = render(StagingPlanEditor, { team: { ...team, phase: 'staged', members: [cli, { ...cli, name: 'Second' }] } })
  assert.doesNotMatch(onlyCli, /data-staged-batch-models/)
})

test('a plan can be reviewed without a catalog and identifies members requesting writes', () => {
  const staged = { ...team, phase: 'staged', members: [{ ...cli, activity: 'idle', status: 'idle', sandbox: 'workspace-write' }] }
  const modelDirectory = stagedModelDirectory(staged, { directoryFor() { throw new Error('no directory') } })
  assert.equal(modelDirectory, undefined)
  const html = render(TeamSection, { team: staged, modelDirectory, onContinuePlanning() {}, onDiscarded() {} })
  assert.match(html, /data-staging-editor/)
  assert.ok(html.includes(t('plan.member.codexWrites', { names: cli.name })))
  assert.ok(html.includes('Codex CLI · workspace-write · custom-model · high'))
})

test('working CLI members need no child id and still block partial-state model changes', () => {
  const running = { ...team, runtimeControl: { status: 'partial' } }
  assert.ok(isTeamRunning({ ...running, tasks: [] }))
  const html = render(TeamSection, { team: running, workspace: true, onNavigate() {} })
  assert.match(html, /data-backend="codex" data-activity="working"/)
  assert.ok(html.includes('Codex CLI · read-only'))
  assert.ok(html.includes('codex/custom-model'))
  assert.ok(html.includes('high'))
  assert.doesNotMatch(render(RuntimeControls, { team: running }), /data-runtime-edit-models/)
  assert.match(render(RuntimeControls, { team: { ...running, members: [dsh] } }), /data-runtime-edit-models/)
})

test('CLI inspector queues task guidance and hides DSH-only actions', () => {
  const html = render(MemberInspector, { team, member: cli, onOpenSidePane() {} })
  assert.ok(html.includes(en['inspector.codexHint']))
  assert.ok(html.includes(t('inspector.codexPlaceholder', { name: cli.name })))
  assert.doesNotMatch(html, /data-inspector-compact|Open full transcript|Open side-by-side/)
  const idle = render(MemberInspector, { team, member: { ...cli, currentTask: '', activity: 'idle', status: 'idle' } })
  assert.doesNotMatch(idle, /<form/)
  assert.match(render(MemberInspector, { team, member: dsh }), /data-inspector-compact/)
})

test('historic create metadata keeps only public route fields', () => {
  const identity = parseAgentTeamsCreateResult({ team_id: 'mixed', members: [{ ...cli, sandbox: 'read-only', privateField: 'ignored' }] })
  assert.deepEqual(identity.members, [{
    id: '', name: cli.name, role: cli.role, backend: 'codex', sandbox: 'read-only',
    provider: 'codex', model: 'custom-model', reasoningEffort: 'high',
  }])
})
