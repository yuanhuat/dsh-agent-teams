import type { TeamTask, TeamState, TeamMember, TeamMessage } from './types.ts';
export declare const defaultContext: {
    maxDependencyChars: number;
    maxPerDependencyChars: number;
    maxTeamGoalChars: number;
    maxProtocolChars: number;
    maxHandoffChars: number;
    maxReads: number;
    maxReadChars: number;
    maxPromptChars: number;
};
export type ContextPolicy = typeof defaultContext;
export type ContextConfig = {
    context?: Partial<ContextPolicy>;
    execution?: {
        workspaces?: Array<{
            path: string;
            context?: Partial<ContextPolicy>;
        }>;
    };
};
export declare function validateContextConfig(config: ContextConfig): void;
export declare function contextPolicy(config: ContextConfig, workspace: string): ContextPolicy;
export declare function chars(value: string): number;
export declare function compact(value: string, limit: number): string;
export type DependencyOutput = {
    id: string;
    subject: string;
    profileSeedId?: string;
    output?: string;
    status?: string;
    verdict?: string;
    attempt?: number;
    summary?: string;
};
export declare function directInputs(tasks: readonly TeamTask[], current: TeamTask, warn?: (message: string) => void): DependencyOutput[];
/** Reserve a minimal index first. Distribute surplus from small inputs fairly. */
export declare function dependencyBlock(items: readonly DependencyOutput[], policy?: ContextPolicy): {
    text: string;
    truncated: number;
    over: boolean;
};
export type ContextStat = {
    delivery: 'queued' | 'returned' | 'submitted' | 'failed';
    backend: 'dsh' | 'codex';
    attempt: number;
    turn: number;
    kind: 'assignment' | 'claim' | 'lookup' | 'continuation' | 'resume';
    totalChars: number;
    contractChars: number;
    rulesChars: number;
    dependencyChars: number;
    evidenceChars: number;
    guidanceChars: number;
    protocolChars: number;
    lookupChars: number;
    directCount: number;
    truncatedCount: number;
    reused: boolean;
    overBudget: boolean;
    at: number;
};
export declare function isStat(v: unknown): v is ContextStat;
export declare function rememberStat(task: TeamTask, stat: ContextStat): void;
export declare function currentContract(t: TeamTask): {
    id: string;
    subject: string;
    description: string | undefined;
    assignee: string | undefined;
    kind: import("./types.ts").TaskKind;
    round: number | undefined;
    dependencies: string[];
    objective: string | undefined;
    inScope: string[] | undefined;
    outOfScope: string[] | undefined;
    acceptance: string[] | undefined;
    verify: string[] | undefined;
    deliverables: string[] | undefined;
    nonGoals: string[] | undefined;
    reviewedTaskId: string | undefined;
    sourceTaskId: string | undefined;
    sourceFindingIds: string[] | undefined;
    findingSourceTaskIds: string[] | undefined;
    coverageOf: string[] | undefined;
    revision: number;
};
export declare function buildContext(team: TeamState, task: TeamTask, member: TeamMember, policy: ContextPolicy, workspace?: string, instructions?: string, mail?: TeamMessage[], lookup?: string): {
    assignment: {
        id: string;
        subject: string;
        description: string | undefined;
        assignee: string | undefined;
        kind: import("./types.ts").TaskKind;
        round: number | undefined;
        dependencies: string[];
        objective: string | undefined;
        inScope: string[] | undefined;
        outOfScope: string[] | undefined;
        acceptance: string[] | undefined;
        verify: string[] | undefined;
        deliverables: string[] | undefined;
        nonGoals: string[] | undefined;
        reviewedTaskId: string | undefined;
        sourceTaskId: string | undefined;
        sourceFindingIds: string[] | undefined;
        findingSourceTaskIds: string[] | undefined;
        coverageOf: string[] | undefined;
        revision: number;
    };
    role: string;
    rules: Record<string, string>;
    evidence: string;
    guidance: {
        handoff: {
            from: string;
            attempt: number;
            text: string;
        } | undefined;
        previous: string;
        guidance: {
            from: string;
            content: string;
        }[];
    };
    lookup: string | undefined;
    dependencies: string;
    fingerprint: string;
    blockers: string[];
    directCount: number;
    truncatedCount: number;
    overBudget: boolean;
};
export type TaskContext = ReturnType<typeof buildContext>;
/** Measure the actual serialized payload. Separators, wrappers and key names
 * are charged to protocol, not to a hypothetical reconstructed prompt. */
export declare function measure(text: string, task: TeamTask, backend: ContextStat['backend'], kind: ContextStat['kind'], context?: TaskContext, reused?: boolean, lookup?: string): ContextStat;
/** Stable instructions are already in the active DSH persona. Do not repeat
 * them on every dispatch; retain long protocols and full cold-recovery text. */
export declare function withoutResidentRules(input: TaskContext, member: TeamMember, firstSpawn: boolean): {
    rules: {
        [k: string]: string;
    };
    assignment: {
        id: string;
        subject: string;
        description: string | undefined;
        assignee: string | undefined;
        kind: import("./types.ts").TaskKind;
        round: number | undefined;
        dependencies: string[];
        objective: string | undefined;
        inScope: string[] | undefined;
        outOfScope: string[] | undefined;
        acceptance: string[] | undefined;
        verify: string[] | undefined;
        deliverables: string[] | undefined;
        nonGoals: string[] | undefined;
        reviewedTaskId: string | undefined;
        sourceTaskId: string | undefined;
        sourceFindingIds: string[] | undefined;
        findingSourceTaskIds: string[] | undefined;
        coverageOf: string[] | undefined;
        revision: number;
    };
    role: string;
    evidence: string;
    guidance: {
        handoff: {
            from: string;
            attempt: number;
            text: string;
        } | undefined;
        previous: string;
        guidance: {
            from: string;
            content: string;
        }[];
    };
    lookup: string | undefined;
    dependencies: string;
    fingerprint: string;
    blockers: string[];
    directCount: number;
    truncatedCount: number;
    overBudget: boolean;
};
export declare function contextText(input: TaskContext): string;
