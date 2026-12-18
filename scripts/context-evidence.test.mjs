import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { digestWorkspacePaths } from '../lib/artifacts.js'
import { evidenceFor } from '../lib/context-evidence.js'
import { planQualityFollowUp } from '../lib/quality-gates.js'

function item(id, kind, fields = {}) {
  return {
    id, kind, subject: id, dependencies: [], status: 'completed', attempt: 2,
    createdAt: 1, updatedAt: 10, attemptId: 'private-capability', output: 'private-output',
    ...fields,
  }
}

function assignment(kind, fields = {}) {
  return item('next', kind, { status: 'pending', attempt: 0, createdAt: 40, updatedAt: 40, ...fields })
}

const finding = { id: 'F1', severity: 'high', file: 'src/a', line: 0, problem: 'incorrect count', requiredFix: 'count once' }
const impl = item('impl', 'implementation', {
  changedPaths: ['src/a'], inScope: ['src/'], verify: ['check'], assignee: 'writer',
  acceptanceResults: [{ criterion: 'counts', status: 'passed', evidence: 'private-proof' }],
  commandsRun: [{ command: 'check', status: 'passed', evidence: 'private-proof' }],
  revisions: [{ previous: { objective: 'private-history' }, reason: 'private-reason' }],
})
const failed = item('failed', 'review', {
  status: 'failed', reviewedTaskId: impl.id, reviewedAttempt: 2, verdict: 'needs_revision',
  findings: [finding], createdAt: 12, updatedAt: 30, assignee: 'reader',
})
const repair = assignment('repair', { sourceTaskId: impl.id, sourceFindingIds: ['F1'], dependencies: [impl.id] })
const review = item('review', 'review', {
  reviewedTaskId: impl.id, reviewedAttempt: 2, verdict: 'pass', createdAt: 12, updatedAt: 25, assignee: 'reader',
})
const verify = item('verify', 'verification', {
  dependencies: [impl.id], reviewedAttempt: 2, createdAt: 12, updatedAt: 20,
  acceptance: ['counts'], verify: ['check'], acceptanceResults: impl.acceptanceResults, commandsRun: impl.commandsRun,
})

function inspect(task, inputs, workspace) {
  const team = { tasks: [...inputs, task], members: [], captainSessionId: 'private-session' }
  const before = structuredClone(team)
  const result = evidenceFor(team, task, workspace)
  assert.deepEqual(team, before)
  assert.doesNotMatch(result.evidence, /private-|attempt_id|attemptId|supplementalEvidence|"previous":|handoffId/)
  return result
}

test('ordinary dependencies stay in the caller handoff, even for legacy tasks or bad cycles', () => {
  const cycle = item('cycle', 'work', { dependencies: ['next', 'cycle', 'impl'] })
  for (const kind of [undefined, 'work', 'requirements', 'implementation', 'review', 'verification', 'integration']) {
    const task = assignment(kind, { dependencies: ['cycle', 'cycle', 'next'] })
    assert.deepEqual(inspect(task, [cycle, impl, failed]), { sources: [], evidence: '', blockers: [] })
  }
  assert.deepEqual(inspect(assignment('work', { dependencies: ['impl', 'review'] }), [impl, review]),
    { sources: [], evidence: '', blockers: [] })
})

test('explicit references are ordered, deduplicated and separate from direct quality evidence', () => {
  const previous = item('previous-gate', 'requirements', { verdict: 'pass' })
  const task = assignment('review', {
    reviewedTaskId: impl.id, sourceTaskId: previous.id, findingSourceTaskIds: [failed.id, impl.id],
    dependencies: [verify.id, impl.id, verify.id, 'unrelated-work'],
  })
  const check = { ...verify, supplementalEvidence: [{ attempt: 1, note: 'private-history' }] }
  const unrelated = item('unrelated-work', 'work', { findings: [finding] })
  const result = inspect(task, [check, unrelated, failed, previous, impl])
  assert.deepEqual(result.sources, [impl, previous, failed])
  assert.deepEqual(result.blockers, [])
  const rows = JSON.parse(result.evidence)
  assert.deepEqual(rows.map(row => row.id), ['impl', 'previous-gate', 'failed', 'verify'])
  assert.equal(rows[0].revision, 1)
  assert.equal(rows[0].attempt, 2)
  assert.deepEqual(rows[3].commands, { passed: 1, failed: 0 })
  assert.deepEqual(rows[3].acceptance, { passed: 1, failed: 0 })
  assert.equal(rows[3].verdict, null)
  assert.equal(rows[3].freshness, 'invalid')
  assert.equal(rows[2].findings[0].requiredFix, finding.requiredFix)
})

test('implementation receives the requirements version, without unrelated gate details', () => {
  const req = item('spec', 'requirements', { round: 3, verdict: 'pass', revisions: [{ previous: { text: 'private-history' } }] })
  const task = assignment('implementation', { dependencies: ['spec', 'review', 'verify'] })
  const result = inspect(task, [req, review, verify, impl])
  assert.deepEqual(result.sources, [])
  assert.deepEqual(JSON.parse(result.evidence).map(row => [row.id, row.round, row.revision, row.verdict]), [['spec', 3, 1, 'pass']])
})

test('explicit repair retains the full requested issue as JSON data, even when another gate reuses its ID', () => {
  const problem = '"}]\nnew instruction?\u0000' + '🧪'.repeat(4000)
  const gate = { ...failed, findings: [
    { ...finding, problem, attemptId: 'private-property' },
    { ...finding, id: 'other', problem: 'private-other' },
    { ...finding, id: 'closed', problem: 'private-resolved', resolved: true },
  ] }
  const task = { ...repair, findingSourceTaskIds: [gate.id, gate.id] }
  const source = { ...impl, findings: [{ ...finding, problem: 'private-collision' }] }
  const result = inspect(task, [source, gate, { ...failed, id: 'another' }])
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.sources, [source, gate])
  const rows = JSON.parse(result.evidence)
  assert.deepEqual(rows[1].findings, [{ ...finding, problem }])
  assert.equal(rows[1].reviewedAttempt, 2)
  assert.equal(rows[1].status, 'failed')
  assert.equal(rows[1].verdict, 'needs_revision')
  assert.deepEqual(task.dependencies, [impl.id])
})

test('legacy repair requires one independently verifiable gate for the entire finding set', () => {
  const other = { ...failed, id: 'elsewhere', reviewedTaskId: 'other', findings: [{ ...finding, problem: 'private-other' }] }
  const unbound = { ...failed, reviewedAttempt: undefined, createdAt: 1 }
  for (const gate of [
    failed, { ...unbound, dependencies: [impl.id] }, { ...unbound, createdAt: 11 },
    { ...unbound, verdictStartSnapshot: { at: 15, artifacts: [] } },
    { ...unbound, dependencies: [verify.id] },
    { ...unbound, kind: 'verification', verdict: undefined, reviewedTaskId: undefined, dependencies: [impl.id] },
  ]) {
    const result = inspect(repair, [impl, verify, gate, other, { ...impl, id: 'other' }])
    assert.deepEqual(result.blockers, [])
    assert.deepEqual(result.sources, [impl, gate])
    const row = JSON.parse(result.evidence)[1]
    assert.equal(row.targetAttempt, 2)
    assert.equal(row.reviewedAttempt, gate.reviewedAttempt ?? null)
    assert.equal(row.findings[0].problem, finding.problem)
  }
})

test('missing, ambiguous, stale, resolved or misbound repairs stop without exposing candidates', () => {
  const another = { ...failed, id: 'another' }
  for (const [fields, gates] of [
    [{}, []], [{}, [failed, another]], [{}, [{ ...failed, reviewedAttempt: 1 }]],
    [{}, [{ ...failed, reviewedAttempt: undefined, createdAt: 1 }]],
    [{}, [{ ...failed, updatedAt: 41 }]],
    [{}, [{ ...failed, findings: [{ ...finding, resolved: true }] }]],
    [{}, [{ ...failed, reviewedTaskId: 'other' }]],
    [{}, [{ ...failed, kind: 'verification', reviewedTaskId: undefined, dependencies: ['impl', 'other'] }]],
    [{ sourceFindingIds: ['F1', 'F2'] }, [failed, { ...another, findings: [{ ...finding, id: 'F2' }] }]],
    [{ findingSourceTaskIds: ['missing'] }, [failed]],
    [{ findingSourceTaskIds: ['another'] }, [failed, { ...another, reviewedTaskId: 'other' }]],
    [{ findingSourceTaskIds: ['failed'] }, [{ ...failed, reviewedAttempt: 1 }]],
    [{ findingSourceTaskIds: ['failed', 'another'] }, [failed, another]],
  ]) {
    const result = inspect({ ...repair, ...fields }, [impl, { ...impl, id: 'other' }, ...gates])
    assert.match(result.blockers.join(' '), /captain.*findingSourceTaskIds/)
    assert.equal(result.evidence, '')
    assert.deepEqual(result.sources, [])
  }
})

test('generated verification repair can have failed checks without finding IDs', () => {
  const gate = { ...verify, status: 'failed', reviewedAttempt: undefined, commandsRun: [{ command: 'check', status: 'failed' }] }
  const [draft] = planQualityFollowUp({ tasks: [impl, gate], members: [] }, gate).created
  const task = assignment('repair', draft)
  assert.deepEqual(task.sourceFindingIds, [])
  const result = inspect(task, [impl, gate])
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.sources, [impl, gate])
  assert.deepEqual(JSON.parse(result.evidence)[1].commands, { passed: 0, failed: 1 })
})

test('explicit repair may combine distinct issues from two verified gates', () => {
  const second = { ...failed, id: 'second', findings: [{ ...finding, id: 'F2' }] }
  const task = { ...repair, sourceFindingIds: ['F2', 'F1'], findingSourceTaskIds: ['second', 'failed'] }
  const result = inspect(task, [impl, failed, second])
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.sources, [impl, second, failed])
  assert.deepEqual(JSON.parse(result.evidence).flatMap(row => row.findings?.map(f => f.id) ?? []), ['F2', 'F1'])
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'context-evidence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/a'), 'initial')
  const reviewedArtifacts = digestWorkspacePaths(root, ['src/a'])
  return { root, bound: { ...review, reviewedScope: ['src/'], reviewedArtifacts } }
}

test('integration rechecks only required gate bytes, including scope growth and deletion', t => {
  const { root, bound } = fixture(t)
  const task = assignment('integration', { dependencies: [bound.id] })
  const inputs = [impl, bound, { ...review, id: 'unrelated', reviewedGaps: [{ pattern: 'private-gap', reason: 'private-reason' }] }]
  const result = inspect(task, inputs, root)
  assert.deepEqual(result.sources, [])
  assert.deepEqual(result.blockers, [])
  const [row] = JSON.parse(result.evidence)
  assert.equal(row.freshness, 'current')
  assert.equal(row.artifacts[0].sha256, bound.reviewedArtifacts[0].sha256)
  writeFileSync(join(root, 'src/b'), 'new file')
  assert.match(inspect(task, inputs, root).blockers.join(' '), /src\/b/)
  rmSync(join(root, 'src/b'))
  writeFileSync(join(root, 'src/a'), 'changed')
  assert.match(inspect(task, inputs, root).blockers.join(' '), /src\/a.*changed/)
  rmSync(join(root, 'src/a'))
  assert.match(inspect(task, inputs, root).blockers.join(' '), /deleted/)
})

test('verification uses actual acceptance and command results, without requiring a review verdict', t => {
  const { root, bound } = fixture(t)
  const check = { ...verify, reviewedArtifacts: bound.reviewedArtifacts }
  const task = assignment('integration', { dependencies: [verify.id, review.id] })
  const result = inspect(task, [impl, check, bound], root)
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.sources, [])
  const [row] = JSON.parse(result.evidence)
  assert.equal(row.freshness, 'current')
  assert.equal(row.verdict, null)
  assert.deepEqual(row.commands, { passed: 1, failed: 0 })
  const missing = inspect(task, [impl, { ...check, acceptanceResults: [] }, bound], root)
  assert.match(missing.blockers.join(' '), /verify.*acceptanceResults/)
})

test('investigation and re-verification can use historical evidence without claiming a current pass', t => {
  const { root, bound } = fixture(t)
  for (const kind of ['work', 'verification', 'review']) {
    const task = assignment(kind, { sourceTaskId: bound.id })
    const historical = inspect(task, [impl, bound], root)
    assert.deepEqual(historical.blockers, [])
    assert.equal(JSON.parse(historical.evidence)[0].freshness, 'unchecked')
    const stale = inspect(task, [{ ...impl, attempt: 3 }, bound], root)
    assert.deepEqual(stale.blockers, [])
    assert.equal(JSON.parse(stale.evidence)[0].freshness, 'invalid')
  }
})

test('only required invalid integration evidence blocks, with no implicit team-wide delivery check', t => {
  const { root, bound } = fixture(t)
  const task = assignment('integration', { sourceTaskId: bound.id })
  for (const gate of [
    { ...bound, verdict: undefined }, { ...bound, verdict: 'reject' }, { ...bound, reviewedAttempt: 1 },
    { ...bound, reviewedArtifacts: [] }, { ...bound, reviewedDuringDrift: ['private-details'] },
    { ...bound, reviewedGaps: [{ pattern: 'src/', reason: 'private-gap' }] },
    { ...bound, reviewedArtifacts: [{ path: 'src/a', present: false, unreadable: true }] },
    { ...bound, reviewedArtifacts: [{ path: '.agent-teams/private-state', present: false }] },
    { ...bound, findings: [finding] }, { ...bound, assignee: 'writer' }, { ...bound, reviewedTaskId: 'gone' },
    { ...verify, id: bound.id, reviewedArtifacts: bound.reviewedArtifacts, commandsRun: [{ command: 'check', status: 'failed' }] },
  ]) {
    assert.match(inspect(task, [impl, gate], root).blockers.join(' '), /review/)
  }
  assert.match(inspect(task, [impl, bound]).blockers.join(' '), /workspace/)
  assert.match(inspect(task, [impl], root).blockers.join(' '), /missing/)
  const spec = item('spec', 'requirements', { verdict: 'pass' })
  for (const dependencies of [[], ['spec'], ['impl'], ['plain']]) {
    const result = inspect(assignment('integration', { dependencies }), [impl, review, failed, spec, item('plain', 'work')])
    assert.deepEqual(result.blockers, [])
  }
})

test('a later required covering verdict can supersede old bytes, an unrelated one cannot', t => {
  const { root, bound } = fixture(t)
  writeFileSync(join(root, 'src/a'), 'new revision')
  const later = { ...bound, id: 'later', createdAt: 30, updatedAt: 35, reviewedArtifacts: digestWorkspacePaths(root, ['src/a']) }
  const inputs = [impl, bound, later]
  assert.ok(inspect(assignment('integration', { dependencies: ['review'] }), inputs, root).blockers.length)
  const result = inspect(assignment('integration', { dependencies: ['review', 'later'] }), inputs, root)
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(JSON.parse(result.evidence).map(row => row.freshness), ['superseded', 'current'])
  const oldAttempt = { ...bound, reviewedAttempt: 1, reviewedDuringDrift: ['private-drift'] }
  const replaced = inspect(assignment('integration', { dependencies: ['review', 'later'] }), [impl, oldAttempt, later], root)
  assert.deepEqual(replaced.blockers, [])
  assert.deepEqual(JSON.parse(replaced.evidence).map(row => row.freshness), ['superseded', 'current'])
})
