import type { TeamState, TeamTask } from './types.ts';
type Index = ReadonlyMap<string, TeamTask>;
/** Resolve all requested findings together. Never splice several guesses
 * into a legacy repair, or fall back to guessing after an explicit mismatch. */
export declare function repairGates(task: TeamTask, index: Index): TeamTask[] | undefined;
/**
 * Only `evidence` is member-facing. `sources` holds host-side task references
 * for the caller's bounded handoff projection, never a serialization payload.
 * The caller owns authorization, readiness, contract warnings and delivery.
 */
export declare function evidenceFor(team: TeamState, task: TeamTask, workspace?: string): {
    sources: TeamTask[];
    evidence: string;
    blockers: string[];
};
export {};
