/** Same-step DSH handoff deduplication. A receipt never grants task access. */
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { TeamState, TeamTask } from './types.ts';
/** Include once on its own line in the DSH assignment. Old process markers expire on restart. */
export declare function receiptMarker(teamId: string, task: TeamTask, fingerprint: string, body: string): string;
/** Invalidate before awaiting downstream middleware, including on rejection or failure. */
export declare function beginReceiptStep({ agent, turn, step, signal, messages }: {
    agent: Agent;
    turn: number;
    step: number;
    signal: AbortSignal;
    messages: readonly UserMessage[];
}): ((admitted: readonly UserMessage[]) => void) | undefined;
/** Call only after ordinary claim authorization, with the fresh task under the team lock. */
export declare function canReuseReceipt(agent: Agent, team: TeamState, task: TeamTask, fingerprint: string): boolean;
