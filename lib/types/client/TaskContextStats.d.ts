import type { ContextStat } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
/** Only display host counters. Session telemetry cannot attribute usage to a task or turn. */
export declare function TaskContextStats({ stats, t }: {
    readonly stats?: readonly ContextStat[];
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
