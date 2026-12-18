interface CodexInput {
    executable: string;
    workspace: string;
    workspaceIdentity?: {
        dev: bigint;
        ino: bigint;
    };
    stateRoot: string;
    model: string;
    effort: string;
    sandbox: 'read-only' | 'workspace-write';
    prompt: string;
    timeoutMs: number;
    signal: AbortSignal;
}
/** Run one authorized turn. The caller owns result validation and team state. */
export declare function runCodex(input: CodexInput): Promise<string>;
export {};
