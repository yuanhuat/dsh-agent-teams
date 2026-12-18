import type { CodexConfig } from './codex-runtime.ts';
export type ExecutionLimits = {
    maxMembers: number;
    maxConcurrency: number;
    timeoutMs: number;
    maxTurns: number;
};
export type LimitOverrides = Partial<ExecutionLimits>;
interface LimitLayer {
    defaults?: LimitOverrides;
    ceilings?: LimitOverrides;
}
export interface WorkspacePolicy extends LimitLayer {
    context?: Partial<import('./task-context.ts').ContextPolicy>;
    path: string;
    writable?: boolean;
    models?: string[];
    efforts?: string[];
}
export interface ExecutionConfig {
    context?: Partial<import('./task-context.ts').ContextPolicy>;
    codex?: CodexConfig;
    maxMembers?: number;
    execution?: LimitLayer & {
        workspaces?: WorkspacePolicy[];
    };
}
export declare function checkLimit(key: keyof ExecutionLimits, value: unknown): number;
export declare function parseLimits(value: unknown): LimitOverrides;
export declare function isValidLimits(value: unknown): boolean;
/** Validate the entire owner configuration at mount, even for idle workspaces. */
export declare function validateExecutionConfig(policy: ExecutionConfig): void;
/** Retain the saved request, but never grant more than the current owner
 * ceiling after an administrator tightens policy. New edits are always strict. */
export declare function inspectLimits(policy: ExecutionConfig, workspace: string, team?: LimitOverrides): {
    effective: {
        maxMembers: number;
        maxConcurrency: number;
        timeoutMs: number;
        maxTurns: number;
    };
    over: string[];
    global: {
        maxMembers: number;
        maxConcurrency: number;
        timeoutMs: number;
        maxTurns: number;
    };
    ceilings: ExecutionLimits;
    inherited: ExecutionLimits;
    workspaceKey: string;
    codex: CodexConfig | undefined;
};
/** Resolve persisted overrides under a possibly lower owner ceiling. New
 * requests must use resolveLimits instead: out-of-policy submissions fail. */
export declare function savedLimits(policy: ExecutionConfig, workspace: string, team?: LimitOverrides, memberTimeout?: number): {
    effective: {
        maxMembers: number;
        maxConcurrency: number;
        timeoutMs: number;
        maxTurns: number;
    };
    over: string[];
    global: {
        maxMembers: number;
        maxConcurrency: number;
        timeoutMs: number;
        maxTurns: number;
    };
    ceilings: ExecutionLimits;
    inherited: ExecutionLimits;
    workspaceKey: string;
    codex: CodexConfig | undefined;
};
/** No directory prefix matching. Aliases share the same workspace budget. */
export declare function resolveLimits(policy: ExecutionConfig, workspace: string, team?: LimitOverrides, memberTimeout?: number): {
    global: {
        maxMembers: number;
        maxConcurrency: number;
        timeoutMs: number;
        maxTurns: number;
    };
    ceilings: ExecutionLimits;
    inherited: ExecutionLimits;
    effective: ExecutionLimits;
    workspaceKey: string;
    codex: CodexConfig | undefined;
};
export {};
