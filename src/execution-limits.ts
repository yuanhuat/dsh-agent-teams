/** Owner policy is external to the workspace. Persist only requested overrides. */
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import type { CodexConfig } from './codex-runtime.ts'

export type ExecutionLimits = {
  maxMembers: number
  maxConcurrency: number
  timeoutMs: number
  maxTurns: number
}
export type LimitOverrides = Partial<ExecutionLimits>
interface LimitLayer {
  defaults?: LimitOverrides
  ceilings?: LimitOverrides
}
export interface WorkspacePolicy extends LimitLayer {
  context?: Partial<import('./task-context.ts').ContextPolicy>
  path: string
  writable?: boolean
  models?: string[]
  efforts?: string[]
}
export interface ExecutionConfig {
  context?: Partial<import('./task-context.ts').ContextPolicy>
  codex?: CodexConfig
  maxMembers?: number
  execution?: LimitLayer & { workspaces?: WorkspacePolicy[] }
}

const keys = ['maxMembers', 'maxConcurrency', 'timeoutMs', 'maxTurns'] as const
export function checkLimit(key: keyof ExecutionLimits, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(key + ' must be a positive safe integer')
  }
  // The Node timer API turns a larger delay into a one-millisecond timeout.
  if (key === 'timeoutMs' && value > 2_147_483_647) throw new Error('timeoutMs exceeds the Node timer range')
  return value
}

export function parseLimits(value: unknown): LimitOverrides {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('limits must be an object')
  const result: LimitOverrides = {}
  for (const [name, n] of Object.entries(value)) {
    const key = keys.find(k => k === name)
    if (!key) throw new Error('Unknown execution limit: ' + name)
    if (n !== undefined) result[key] = checkLimit(key, n)
  }
  return result
}

export function isValidLimits(value: unknown): boolean {
  try { parseLimits(value); return true } catch { return false }
}

function override(base: ExecutionLimits, patch: unknown, ceilings: ExecutionLimits): ExecutionLimits {
  const provided = parseLimits(patch)
  const result = { ...base }
  for (const key of keys) {
    const n = provided[key]
    if (n !== undefined && n > ceilings[key]) throw new Error(key + ' exceeds the owner ceiling (' + ceilings[key] + ')')
    // A lower workspace cap narrows inherited defaults without changing siblings.
    result[key] = n ?? Math.min(base[key], ceilings[key])
  }
  return result
}

function globalLimits(policy: ExecutionConfig) {
  const legacy = {
    maxMembers: policy.maxMembers ?? 8,
    maxConcurrency: policy.codex?.maxConcurrency ?? 2,
    timeoutMs: policy.codex?.timeoutMs ?? 900_000,
    maxTurns: 8,
  }
  parseLimits(legacy)
  const global = { ...legacy, ...parseLimits(policy.execution?.ceilings) }
  return { global, defaults: override(legacy, policy.execution?.defaults, global) }
}

function restrict(allowed: string[], selected: string[] | undefined, key: string): string[] {
  if (selected === undefined) return allowed
  if (!Array.isArray(selected) || !selected.length || selected.some(v => !allowed.includes(v))) {
    throw new Error('Workspace ' + key + ' must be a nonempty subset of the owner allowlist')
  }
  return [...selected]
}

function scopedCodex(config: CodexConfig | undefined, entry?: WorkspacePolicy): CodexConfig | undefined {
  if (!entry) return config
  const models = restrict(config?.models ?? [], entry.models, 'models')
  const efforts = restrict(config?.efforts?.length ? config.efforts : ['high'], entry.efforts, 'efforts')
  const writable = config?.writableWorkspaces?.includes(entry.path) ?? false
  if (entry.writable === true && !writable) throw new Error('Workspace write permission requires the global writableWorkspaces allowlist')
  return config && { ...config, models, efforts, writableWorkspaces: writable && entry.writable !== false ? [entry.path] : [] }
}

/** Validate the entire owner configuration at mount, even for idle workspaces. */
export function validateExecutionConfig(policy: ExecutionConfig): void {
  const { global, defaults } = globalLimits(policy)
  const paths = new Set<string>()
  for (const entry of policy.execution?.workspaces ?? []) {
    if (!entry.path || !isAbsolute(entry.path) || normalize(entry.path) !== entry.path || entry.path.endsWith('/')) {
      throw new Error('Execution workspace must be an absolute canonical directory without a trailing slash')
    }
    if (realpathSync(entry.path) !== entry.path || !statSync(entry.path).isDirectory()) throw new Error('Execution workspace must use its real path and be a directory')
    if (paths.has(entry.path)) throw new Error('Duplicate execution workspace: ' + entry.path)
    paths.add(entry.path)
    const cap = override(global, entry.ceilings, global)
    override(defaults, entry.defaults, cap)
    scopedCodex(policy.codex, entry)
  }
}

/** Retain the saved request, but never grant more than the current owner
 * ceiling after an administrator tightens policy. New edits are always strict. */
export function inspectLimits(policy: ExecutionConfig, workspace: string, team?: LimitOverrides) {
  const scope = resolveLimits(policy, workspace)
  const { ceilings, inherited } = scope
  const effective = { ...inherited }
  const over: string[] = []
  for (const key of keys) {
    if (team?.[key] === undefined) continue
    effective[key] = Math.min(checkLimit(key, team[key]), ceilings[key])
    if (team[key] > ceilings[key]) over.push(key)
  }
  return { ...scope, effective, over }
}

/** Resolve persisted overrides under a possibly lower owner ceiling. New
 * requests must use resolveLimits instead: out-of-policy submissions fail. */
export function savedLimits(policy: ExecutionConfig, workspace: string, team?: LimitOverrides, memberTimeout?: number) {
  const scope = inspectLimits(policy, workspace, team)
  if (memberTimeout !== undefined) scope.effective.timeoutMs = Math.min(checkLimit('timeoutMs', memberTimeout), scope.ceilings.timeoutMs)
  return scope
}

/** No directory prefix matching. Aliases share the same workspace budget. */
export function resolveLimits(policy: ExecutionConfig, workspace: string, team?: LimitOverrides, memberTimeout?: number) {
  const { global, defaults } = globalLimits(policy)
  const workspaceKey = policy.execution?.workspaces?.length || policy.codex?.enabled ? realpathSync(workspace) : workspace
  const entry = policy.execution?.workspaces?.find(rule => rule.path === workspaceKey)
  const ceilings = override(global, entry?.ceilings, global)
  const inherited = override(defaults, entry?.defaults, ceilings)
  const effective = override(inherited, team, ceilings)
  if (memberTimeout !== undefined) effective.timeoutMs = override(effective, { timeoutMs: memberTimeout }, ceilings).timeoutMs
  return { global, ceilings, inherited, effective, workspaceKey, codex: scopedCodex(policy.codex, entry) }
}
