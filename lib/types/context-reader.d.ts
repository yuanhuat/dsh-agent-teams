import type { TeamState, TeamTask } from './types.ts';
declare const columns: {
    output: never[];
    findings: string[];
    changedPaths: never[];
    acceptanceResults: string[];
    commandsRun: string[];
    reviewedArtifacts: string[];
};
type Field = keyof typeof columns;
type Page = {
    sourceTaskId: string;
    field: Field;
    offset: number;
    chars: number;
    version: string;
};
export type ContextReads = {
    attempt: number;
    pages: Page[];
};
/** Validate the durable history independently of the current (possibly tightened) policy. */
export declare function isContextReads(value: unknown): value is ContextReads;
/**
 * Caller authenticates the session and persists the successful read under the team lock.
 * Start each source field at zero and continue only at its returned nextOffset.
 * This is recorded evidence. It does not attest to current workspace bytes.
 */
export declare function readContext(team: TeamState, task: TeamTask, memberName: string, attemptId: string, request: unknown, policy: {
    maxReads: number;
    maxReadChars: number;
}): {
    text: string;
    chars: number;
    nextOffset: number | undefined;
    sourceAttempt: number;
    reviewedAttempt: number | undefined;
};
/** Reconstruct prior pages for a fresh ephemeral process; never charge twice.
 * Reject changed sources, tightened permissions or reduced budgets. */
export declare function recallPages(team: TeamState, task: TeamTask, member: string, capability: string, policy: {
    maxReads: number;
    maxReadChars: number;
}): {
    text: string;
    chars: number;
    nextOffset: number | undefined;
    sourceAttempt: number;
    reviewedAttempt: number | undefined;
    request: {
        sourceTaskId: string;
        field: "output" | "findings" | "changedPaths" | "acceptanceResults" | "commandsRun" | "reviewedArtifacts";
        offset: number;
    };
}[];
export {};
