import type { Context } from '@deepseek-ai/cordis';
import type { TeamMember, TeamState, TeamTask } from './types.ts';
import { type TaskContext } from './task-context.ts';
import { runCodex } from './codex-runner.ts';
import { type ExecutionConfig } from './execution-limits.ts';
export interface CodexConfig {
    enabled?: boolean;
    executable?: string;
    models?: string[];
    efforts?: string[];
    writableWorkspaces?: string[];
    timeoutMs?: number;
    maxConcurrency?: number;
}
type RouteInput = {
    backend?: string;
    sandbox?: string;
    model?: string;
    reasoningEffort?: string;
    toolPolicy?: string;
    provider?: string;
    fallback?: unknown;
};
export declare function codexRoute(config: CodexConfig | undefined, input: RouteInput, workspace: string): {
    backend: "codex";
    provider: string;
    model: string;
    reasoningEffort: string;
    sandbox: NonNullable<TeamMember["sandbox"]>;
    fallback: undefined;
} | undefined;
export declare function codexContract(task: TeamTask): {
    id: string;
    subject: string;
    description: string | undefined;
    assignee: string | undefined;
    dependencies: string[];
    kind: import("./types.ts").TaskKind | undefined;
    round: number | undefined;
    objective: string | undefined;
    acceptance: string[] | undefined;
    verify: string[] | undefined;
    inScope: string[] | undefined;
    outOfScope: string[] | undefined;
    deliverables: string[] | undefined;
    nonGoals: string[] | undefined;
    reviewedTaskId: string | undefined;
    sourceTaskId: string | undefined;
    findingSourceTaskIds: string[] | undefined;
};
/** Bind the UI click to the exact persisted plan, including who can write. */
export declare function planFingerprint(team: TeamState): string;
export declare function writeGrant(task: TeamTask): string;
export declare function needsWriteApproval(member: TeamMember, task: TeamTask): boolean;
export declare function effectiveSandbox(member: TeamMember, task: TeamTask): NonNullable<TeamMember['sandbox']>;
export declare function codexPrompt(context: TaskContext, worker: string, canRequest: boolean): string;
export declare function codexRunning(team: TeamState, member: TeamMember): boolean;
export declare function codexActivity(member: TeamMember): "idle" | "working";
export declare function stopCodexMember(team: Pick<TeamState, 'captainSessionId' | 'id'>, member: TeamMember): Promise<void>;
type Dispatch = {
    workspace: string;
    root: string;
    team: TeamState;
    member: TeamMember;
    attempt: string;
    instructions?: string;
    summary: (result: string) => string;
    finish: (team: TeamState, member: TeamMember, task: TeamTask, result: string | undefined, error?: string) => Promise<void>;
    suspended: (team: TeamState, member: TeamMember, task: TeamTask) => Promise<void>;
    settled: () => Promise<void>;
};
/** One queue per plugin. Never wait for a slot or a CLI under the team lock. */
export declare function installCodex(ctx: Context, config?: CodexConfig, execute?: typeof runCodex, policy?: ExecutionConfig): (d: Dispatch) => boolean;
export {};
