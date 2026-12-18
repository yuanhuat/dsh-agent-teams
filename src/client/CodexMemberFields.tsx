/** CLI route names are configured by the owner independently of the DSH catalog. */
import type { AgentTeamsTranslate } from './locales.ts'
import type { StagedMemberDraftFields } from './team-running.ts'
import { ExecutionLimitField } from './ExecutionLimitField.tsx'
import css from './ActivityPanel.module.css'

export function CodexMemberFields({ draft, effectiveTimeoutMs, timeoutCeiling, onChange, t }: {
  readonly draft: StagedMemberDraftFields
  readonly effectiveTimeoutMs?: number
  readonly timeoutCeiling?: number
  readonly onChange: (fields: Partial<Pick<StagedMemberDraftFields, 'sandbox' | 'model' | 'reasoningEffort' | 'timeoutMs'>>) => void
  readonly t: AgentTeamsTranslate
}) {
  return (
    <>
      <label>
        {t('plan.member.sandbox')}
        <select
          name="sandbox"
          value={draft.sandbox ?? 'read-only'}
          onChange={(event) => onChange({ sandbox: event.currentTarget.value === 'workspace-write' ? 'workspace-write' : 'read-only' })}
        >
          <option value="read-only">read-only</option>
          <option value="workspace-write">workspace-write</option>
        </select>
        <small>{t('plan.member.codexGate')}</small>
      </label>
      <div className={css.planGrid}>
        <label>
          {t('plan.member.model')}
          <input
            name="model"
            required
            value={draft.model}
            placeholder={t('plan.member.codexModel')}
            onChange={(event) => onChange({ model: event.currentTarget.value })}
          />
        </label>
        <label>
          {t('plan.member.reasoning')}
          <input
            name="reasoningEffort"
            value={draft.reasoningEffort}
            placeholder={t('plan.member.defaultEffort')}
            onChange={(event) => onChange({ reasoningEffort: event.currentTarget.value })}
          />
        </label>
      </div>
      <ExecutionLimitField
        name="timeoutMs"
        value={draft.timeoutMs}
        effective={effectiveTimeoutMs}
        ceiling={timeoutCeiling}
        onChange={(timeoutMs) => onChange({ timeoutMs })}
        t={t}
      />
    </>
  )
}
