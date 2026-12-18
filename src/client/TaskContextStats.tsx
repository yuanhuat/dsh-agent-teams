import type { ContextStat } from './activity-monitor.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import css from './TaskContextStats.module.css'

const RECENT_EVENTS = 5
const eventKinds = ['assignment', 'claim', 'lookup', 'continuation', 'resume'] as const
const counters = [
  'contractChars', 'rulesChars', 'dependencyChars', 'evidenceChars', 'guidanceChars',
  'protocolChars', 'lookupChars', 'directCount', 'truncatedCount',
] as const

/** Only display host counters. Session telemetry cannot attribute usage to a task or turn. */
export function TaskContextStats({ stats, t }: {
  readonly stats?: readonly ContextStat[]
  readonly t: AgentTeamsTranslate
}) {
  const recent: readonly ContextStat[] = Array.isArray(stats)
    ? stats.slice(-RECENT_EVENTS).filter(stat => stat !== null && typeof stat === 'object').reverse()
    : []
  if (recent.length === 0) {
    return <div className={css.panel} data-context-stats>{t('context.title')} · {t('context.empty')}</div>
  }
  return (
    <details className={css.panel} data-context-stats>
      <summary>
        <strong>{t('context.title')}</strong> · {t('context.recent', { count: recent.length })}
      </summary>
      <p>{t('context.measure')} {t('context.usage')}</p>
      <ol className={css.events} tabIndex={0} aria-label={t('context.title')}>
        {recent.map((stat, index) => (
          <ContextEvent key={`${stat.at}:${index}`} stat={stat} t={t} />
        ))}
      </ol>
    </details>
  )
}

function ContextEvent({ stat, t }: { readonly stat: ContextStat; readonly t: AgentTeamsTranslate }) {
  const missing = t('context.missing')
  const count = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : missing
  const flag = (value: boolean) => typeof value === 'boolean' ? t(value ? 'context.yes' : 'context.no') : missing
  const backend = stat.backend === 'codex' ? 'Codex' : stat.backend === 'dsh' ? 'DSH' : missing
  const kind = eventKinds.includes(stat.kind) ? t(`context.${stat.kind}`) : missing
  const date = new Date(stat.at)
  return (
    <li>
      <div className={css.heading}>
        <strong>{backend} · {kind}</strong>
        <span>{t('context.event', { attempt: count(stat.attempt), turn: count(stat.turn) })}</span>
        {Number.isFinite(stat.at) && Number.isFinite(date.getTime())
          ? <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
          : missing}
        {stat.delivery && <span>{t(`context.${stat.delivery}`)}</span>}
        <strong className={css.total}>{t('context.total', { count: count(stat.totalChars) })}</strong>
      </div>
      <dl className={css.metrics}>
        {counters.map(field => (
          <div key={field}><dt>{t(`context.${field}`)}</dt><dd>{count(stat[field])}</dd></div>
        ))}
        <div><dt>{t('context.omitted')}</dt><dd>{missing}</dd></div>
        <div><dt>{t('context.reused')}</dt><dd>{flag(stat.reused)}</dd></div>
        <div><dt>{t('context.overBudget')}</dt><dd data-warning={stat.overBudget === true}>{flag(stat.overBudget)}</dd></div>
      </dl>
    </li>
  )
}
