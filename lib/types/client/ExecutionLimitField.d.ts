import type { ExecutionLimits } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare function ExecutionLimitField({ name, value, effective, ceiling, minimum, onChange, t }: {
    readonly name: keyof ExecutionLimits;
    readonly value?: number;
    readonly effective?: number;
    readonly ceiling?: number;
    readonly minimum?: number;
    readonly onChange: (value: number | undefined) => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
