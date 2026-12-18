import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'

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
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
hook.deregister()

const member = {
  id: '', name: 'Reviewer', backend: 'codex', role: 'Review', status: 'working', activity: 'working',
  currentTask: 't2', done: 0, total: 1, progress: 0, unread: 0,
  telemetry: { tokenUsage: { uncachedInputTokens: 711, outputTokens: 72, cacheReadTokens: 84, cacheWriteTokens: 0 } },
}
const stat = {
  backend: 'codex', attempt: 2, turn: 3, kind: 'continuation', totalChars: 501,
  contractChars: 120, rulesChars: 61, dependencyChars: 188, evidenceChars: 49, guidanceChars: 31,
  protocolChars: 27, directCount: 4, truncatedCount: 1, reused: false, overBudget: true,
  lookupChars: 16, at: Date.UTC(2026, 11, 18, 10),
}
const task = {
  id: 't2', subject: 'Review', assignee: member.name, status: 'in_progress', state: 'running',
  dependencies: ['t1'], depth: 1,
}
const other = {
  id: 't1', subject: 'Build', assignee: 'Developer', status: 'completed', state: 'completed',
  dependencies: [], depth: 0, contextStats: [{ ...stat, totalChars: 999 }],
}

function render(component, dict, tasks, props = {}) {
  const team = {
    teamId: 'mixed', name: 'Mixed', workspace: 'example', captainSessionId: 'lead', phase: 'running',
    members: [member], tasks, messageCount: 0, captainInbox: [],
  }
  const t = (key, params = {}) => dict[key].replace(/\{(\w+)\}/g, (_, name) => String(params[name]))
  return renderToStaticMarkup(React.createElement(component, { team, t, onNavigate() {}, ...props }))
}

function panelText(html) {
  const panels = html.match(/<details\b[^>]*data-context-stats[^>]*>[\s\S]*?<\/details>/g) ?? []
  assert.equal(panels.length, 1)
  return panels[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

for (const [language, dict] of Object.entries({ en, zh })) {
  test(`task details show only the selected task’s measured counts and separate model usage (${language})`, () => {
    const contextStats = [{ ...stat, prompt: 'private-prompt', attempt_id: 'private-capability', cost: 'private-cost' }]
    const html = render(TeamSection, dict, [other, { ...task, contextStats }], { workspace: true })
    assert.match(html, /data-task-detail="t2"/)
    assert.doesNotMatch(html, /private-/)
    const text = panelText(html)
    assert.ok(text.includes(language === 'en' ? 'Context statistics' : '上下文统计'))
    assert.ok(text.includes(language === 'en' ? 'Codex · Continuation Attempt 2 · Turn 3' : 'Codex · 续接 尝试 2 · 第 3 轮'))
    assert.ok(text.includes(language === 'en' ? 'Characters sent 501' : '发送字符数 501'))
    assert.ok(html.includes(new Date(stat.at).toISOString()))
    for (const field of [
      'contractChars', 'rulesChars', 'dependencyChars', 'evidenceChars', 'guidanceChars',
      'protocolChars', 'lookupChars', 'directCount', 'truncatedCount',
    ]) {
      assert.ok(text.includes(`${dict['context.' + field]} ${stat[field]}`), field)
    }
    assert.ok(text.includes(dict['context.reused'] + ' ' + dict['context.no']))
    assert.ok(text.includes(dict['context.overBudget'] + ' ' + dict['context.yes']))
    assert.ok(text.includes(dict['context.measure']))
    assert.ok(text.includes(dict['context.usage']))
    assert.doesNotMatch(text, /\b(?:711|999)\b/)
  })

  test(`floater keeps the last five deliveries across attempts in reverse snapshot order (${language})`, () => {
    const contextStats = Object.freeze(['assignment', 'claim', 'lookup', 'continuation', 'resume', 'assignment']
      .map((kind, index) => ({
        ...stat, kind, totalChars: 301 + index, at: stat.at + index,
        backend: index < 3 ? 'dsh' : 'codex', attempt: index < 3 ? 1 : 2, reused: kind === 'claim',
      })))
    const text = panelText(render(TeamSection, dict, [{ ...task, contextStats }]))
    assert.deepEqual(text.match(/\b30[1-6]\b/g), ['306', '305', '304', '303', '302'])
    for (const { backend, kind } of contextStats.slice(1)) {
      assert.ok(text.includes((backend === 'dsh' ? 'DSH' : 'Codex') + ' · ' + dict['context.' + kind]))
    }
    assert.ok(text.includes(dict['context.reused'] + ' ' + dict['context.yes']))
  })

  test(`read-only inspector distinguishes real zeros from missing metrics and excludes other owners (${language})`, () => {
    const contextStats = [{ ...stat, lookupChars: 0, evidenceChars: undefined, reused: undefined, overBudget: false }]
    const html = render(MemberInspector, dict, [other, { ...task, contextStats }], { member, readOnly: true })
    const text = panelText(html)
    assert.ok(text.includes(dict['context.lookupChars'] + ' 0'))
    assert.ok(text.includes(dict['context.evidenceChars'] + ' ' + dict['context.missing']))
    assert.ok(text.includes(dict['context.reused'] + ' ' + dict['context.missing']))
    assert.ok(text.includes(dict['context.overBudget'] + ' ' + dict['context.no']))
    assert.doesNotMatch(html, /<form|<select|data-inspector-compact|>Build</)
  })

  test(`archives without events show no invented counts (${language})`, () => {
    const archived = { ...task, status: 'completed', state: 'completed', verdict: 'pass', verdictStale: 'changed' }
    for (const row of [archived, { ...archived, contextStats: [] }]) {
      const html = render(TeamSection, dict, [row], { workspace: true, historic: true, readOnly: true })
      assert.ok(html.includes(language === 'en' ? 'Context statistics · Not recorded' : '上下文统计 · 未记录'))
      assert.ok(!html.includes(dict['context.total'].replace('{count}', '0')))
      assert.match(html, /data-verdict-stale="true"/)
    }
  })
}
