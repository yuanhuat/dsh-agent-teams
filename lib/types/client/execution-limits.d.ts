import type { ActivityTeam, ExecutionLimits } from './activity-monitor.ts';
export declare const limitFields: readonly ["maxMembers", "maxConcurrency", "timeoutMs", "maxTurns"];
export type LimitEdits = Partial<Record<keyof ExecutionLimits, number | null>>;
export declare function limitMinimum(key: keyof ExecutionLimits, memberCount: number): number;
export declare function validLimit(value: number | undefined, ceiling?: number, minimum?: number): boolean;
/** Forget each edit as it is acknowledged, even if other fields are still dirty. */
export declare function pendingLimitEdits(saved: ActivityTeam['limits'], edits: LimitEdits): LimitEdits;
/** Overlay only local edits on the latest snapshot. A cleared field inherits, so omit it from the replacement. */
export declare function stagedLimits(team: Pick<ActivityTeam, 'limits' | 'limitCeilings' | 'members'>, edits: LimitEdits): {
    limits: Partial<ExecutionLimits>;
    dirty: boolean;
    valid: boolean;
};
