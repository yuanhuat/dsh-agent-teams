import type { TeamState } from './types.ts';
/** Scrub BEFORE clipping. A capability can otherwise straddle a page or a
 * head/tail boundary. Team IDs and public task IDs are not capabilities. */
export declare function memberText(team: TeamState): (text: string) => string;
