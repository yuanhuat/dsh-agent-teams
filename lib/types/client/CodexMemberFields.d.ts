/** CLI route names are configured by the owner independently of the DSH catalog. */
import type { AgentTeamsTranslate } from './locales.ts';
import type { StagedMemberDraftFields } from './team-running.ts';
export declare function CodexMemberFields({ draft, onChange, t }: {
    readonly draft: StagedMemberDraftFields;
    readonly onChange: (fields: Partial<Pick<StagedMemberDraftFields, 'sandbox' | 'model' | 'reasoningEffort'>>) => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
