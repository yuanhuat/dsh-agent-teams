import type { ExecutionLimits } from './activity-monitor.ts'
import { validLimit } from './execution-limits.ts'
import type { AgentTeamsTranslate } from './locales.ts'

export function ExecutionLimitField({ name, value, effective, ceiling, minimum = 1, onChange, t }: {
  readonly name: keyof ExecutionLimits
  readonly value?: number
  readonly effective?: number
  readonly ceiling?: number
  readonly minimum?: number
  readonly onChange: (value: number | undefined) => void
  readonly t: AgentTeamsTranslate
}) {
  const valid = validLimit(value, ceiling, minimum)
  return (
    <label>
      {t(`limits.${name}`)}
      <input
        name={name}
        type="number"
        inputMode="numeric"
        min={minimum}
        max={ceiling}
        step={1}
        placeholder={t('limits.inherit')}
        value={Number.isNaN(value) ? '' : value ?? ''}
        aria-invalid={!valid}
        onChange={({ currentTarget }) => {
          // Browsers also report an empty value for incomplete numbers such as "1e".
          const empty = currentTarget.value === '' && !currentTarget.validity.badInput
          onChange(empty ? undefined : currentTarget.valueAsNumber)
        }}
      />
      {(effective !== undefined || ceiling !== undefined) && (
        <small>
          {effective !== undefined && t('limits.effective', { value: effective })}
          {effective !== undefined && ceiling !== undefined && ' · '}
          {ceiling !== undefined && t('limits.ceiling', { value: ceiling })}
        </small>
      )}
      {!valid && <small role="alert">{t('limits.invalid', { minimum })}</small>}
    </label>
  )
}
