/** Native CLI execution. Only this host side holds the task attempt capability. */
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { acknowledgeMailbox, isMemberAdmitted, readTeam, withTeamLock, writeTeam } from "./state.js";
import { readCurrentMailboxLocked } from "./mailbox.js";
import { runCodex } from "./codex-runner.js";
import { resolveLimits, savedLimits } from "./execution-limits.js";
export function codexRoute(config, input, workspace) {
    if (input.backend !== 'codex') {
        if (input.backend && input.backend !== 'dsh')
            throw new Error('Unknown member backend');
        if (input.sandbox)
            throw new Error('sandbox requires backend=codex');
        return undefined;
    }
    if (!config?.enabled)
        throw new Error('Codex CLI members are disabled by the plugin owner');
    if (input.toolPolicy || input.fallback || (input.provider && input.provider !== 'codex')) {
        throw new Error('Codex does not support Harness tool policies, provider overrides or fallback');
    }
    const model = input.model?.trim() || config.models?.[0];
    const effort = input.reasoningEffort?.trim() || config.efforts?.[0] || 'high';
    const sandbox = input.sandbox || 'read-only';
    if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) || !config.models?.includes(model))
        throw new Error('Codex model not permitted by owner');
    if (!/^[a-z0-9_-]+$/.test(effort) || !(config.efforts?.length ? config.efforts : ['high']).includes(effort))
        throw new Error('Codex reasoning effort not permitted by owner');
    if (sandbox !== 'read-only' && sandbox !== 'workspace-write')
        throw new Error('Unsupported Codex sandbox');
    if (sandbox === 'workspace-write' && !config.writableWorkspaces?.some(p => isAbsolute(p) && p === realpathSync(workspace))) {
        throw new Error('Codex writes require an exact owner-approved workspace');
    }
    if (config.executable && !isAbsolute(config.executable))
        throw new Error('Codex executable must be an absolute path');
    return { backend: 'codex', provider: 'codex', model, reasoningEffort: effort, sandbox: sandbox, fallback: undefined };
}
// Approval is bound to the exact assignment, not the mutable member name alone.
export function codexContract(task) {
    const { id, subject, description, assignee, dependencies, kind, round, objective, acceptance, verify, inScope, outOfScope, deliverables, nonGoals, reviewedTaskId, sourceTaskId, findingSourceTaskIds } = task;
    return { id, subject, description, assignee, dependencies, kind, round, objective, acceptance, verify, inScope, outOfScope,
        deliverables, nonGoals, reviewedTaskId, sourceTaskId, findingSourceTaskIds };
}
/** Bind the UI click to the exact persisted plan, including who can write. */
export function planFingerprint(team) {
    return createHash('sha256').update(JSON.stringify(team)).digest('hex');
}
export function writeGrant(task) {
    return createHash('sha256').update(JSON.stringify(codexContract(task))).digest('hex');
}
function writable(member, task) {
    return member.backend === 'codex' && member.sandbox === 'workspace-write'
        && !['verification', 'requirements', 'review'].includes(task.kind ?? 'work');
}
export function needsWriteApproval(member, task) {
    return writable(member, task) && (member.name !== task.assignee || !member.codexWriteGrants?.includes(writeGrant(task)));
}
export function effectiveSandbox(member, task) {
    if (!writable(member, task))
        return 'read-only';
    if (needsWriteApproval(member, task))
        throw new Error('Codex task has no matching Web write approval');
    return 'workspace-write';
}
function promptFor(team, member, task, mail, instructions) {
    const related = new Set([...task.dependencies, ...(task.findingSourceTaskIds ?? []), task.reviewedTaskId, task.sourceTaskId]);
    const dependencies = team.tasks.filter(t => related.has(t.id)).map(t => ({
        id: t.id, subject: t.subject, status: t.status, output: t.output?.slice(0, 2000), findings: t.findings, changedPaths: t.changedPaths,
    }));
    return [
        'You are one AgentTeams worker. Work only on this assignment in the current workspace. Do not access team state, credentials or unrelated paths.',
        'Do not call AgentTeams tools. The host submits your result. Return only a single JSON object, no markdown.',
        'Required: status (completed or failed), output (nonempty summary). Never include secrets.',
        'For review/requirements include verdict (pass, needs_revision or reject); negative verdicts require failed status and findings [{id,severity:low|medium|high|blocker,problem,requiredFix,file?,line?}].',
        'For other quality tasks include acceptanceResults [{criterion,status:passed|failed,evidence}], commandsRun [{command,status:passed|failed,exitCode,evidence}], changedPaths [workspace-relative paths]. Match exact contract order. Only claim observed results.',
        'Guidance supersedes earlier instructions within the approved scope. If continuing, inspect current work first and avoid repeating writes.',
        JSON.stringify({ role: member.role, worker: member.name, instructions, protocol: team.profile?.protocol,
            memberInstructions: member.executionPrompt, goal: team.description, assignment: codexContract(task), dependencies,
            handoff: task.handoffProgress?.text, previous: task.output?.slice(0, 8000), guidance: mail.map(m => ({ from: m.from, content: m.content })) }),
    ].join('\n');
}
const jobs = new Map();
function key(team, member) {
    return JSON.stringify([team.captainSessionId, team.id, member.name]);
}
export function codexRunning(team, member) { return jobs.has(key(team, member)); }
export function codexActivity(member) { return member.status === 'working' ? 'working' : 'idle'; }
export async function stopCodexMember(team, member) {
    if (member.backend !== 'codex')
        return;
    const job = jobs.get(key(team, member));
    job?.controller.abort();
    await job?.done;
}
/** One queue per plugin. Never wait for a slot or a CLI under the team lock. */
export function installCodex(ctx, config, execute = runCodex, policy) {
    const owner = policy ?? { codex: config };
    const owned = new Set();
    const waiting = new Set();
    // Reservations are ordered separately from running CLI calls. A live
    // reduction must evict the newest reservations, never the oldest.
    const preparing = new Set();
    const workspaces = new Map();
    const teams = new Map();
    let sequence = 0;
    let busy = 0;
    let closed = !owner.codex?.enabled;
    const legacy = owner.codex?.maxConcurrency;
    if (!closed && legacy !== undefined && (!Number.isSafeInteger(legacy) || legacy < 1))
        throw new Error('Invalid codex.maxConcurrency');
    function count(map, key, delta) {
        const value = (map.get(key) ?? 0) + delta;
        if (value)
            map.set(key, value);
        else
            map.delete(key);
    }
    function adjustUsage(scope, delta) {
        busy += delta;
        count(workspaces, scope.workspaceKey, delta);
        count(teams, scope.teamKey, delta);
    }
    function fits(scope, limits, additional) {
        return busy + additional <= limits.global.maxConcurrency
            && (workspaces.get(scope.workspaceKey) ?? 0) + additional <= limits.ceilings.maxConcurrency
            && (teams.get(scope.teamKey) ?? 0) + additional <= limits.effective.maxConcurrency;
    }
    // Set iteration preserves arrival order. Skip saturated scopes without moving
    // them behind newer arrivals. Reserve all three counters before yielding.
    function pump() {
        if (closed)
            return;
        for (const entry of [...waiting].sort((a, b) => a.scope.order - b.scope.order)) {
            try {
                const limits = entry.limits();
                if (busy >= limits.global.maxConcurrency)
                    break;
                if (!fits(entry.scope, limits, 1))
                    continue;
                adjustUsage(entry.scope, 1);
                preparing.add(entry.scope);
                entry.admit();
            }
            catch (error) {
                entry.reject(error);
            }
            waiting.delete(entry);
        }
    }
    function acquire(scope, limits, signal) {
        return new Promise((resolve, reject) => {
            if (closed || signal.aborted)
                return resolve(false);
            function cancel() {
                waiting.delete(entry);
                resolve(false);
            }
            const entry = {
                scope, limits,
                admit() { signal.removeEventListener('abort', cancel); resolve(true); },
                reject(error) { signal.removeEventListener('abort', cancel); reject(error); },
            };
            signal.addEventListener('abort', cancel, { once: true });
            waiting.add(entry);
            pump();
        });
    }
    if (!closed)
        ctx.effect(() => async () => {
            closed = true;
            for (const job of owned)
                job.controller.abort();
            await Promise.all([...owned].map(job => job.done));
        }, 'agent-teams: Codex workers');
    async function perform(d, signal) {
        const { root, workspace, attempt } = d;
        const locked = async (fn) => withTeamLock('team:' + root + ':' + d.team.id, async () => {
            const team = await readTeam(root, d.team.id);
            if (!team || team.createdAt !== d.team.createdAt || team.captainSessionId !== d.team.captainSessionId || signal.aborted)
                return;
            const member = team.members.find(m => m.name === d.member.name && m.backend === 'codex');
            const task = team.tasks.find(t => t.attemptId === attempt && t.assignee === member?.name);
            if (!member || member.stopping || member.status === 'removed' || !isMemberAdmitted(team, member.name)
                || !task || task.reassigning || !['claimed', 'in_progress'].includes(task.status))
                return;
            return fn(team, member, task);
        });
        try {
            let requested = d.team.limits;
            let timeoutMs = d.member.timeoutMs;
            let turn = 0;
            const { workspaceKey, ceilings } = savedLimits(owner, workspace, requested, timeoutMs);
            const { dev, ino } = statSync(workspaceKey, { bigint: true });
            const scope = { workspaceKey, teamKey: JSON.stringify([workspaceKey, d.team.id]), order: ++sequence };
            const limits = () => {
                // Already-persisted requests can predate an owner reduction. Bound
                // them on admission; later policy changes are rechecked strictly.
                const bounded = { ...requested };
                for (const name of Object.keys(ceilings)) {
                    const value = bounded[name];
                    if (value !== undefined)
                        bounded[name] = Math.min(value, ceilings[name]);
                }
                const current = resolveLimits(owner, workspace, bounded, timeoutMs === undefined ? undefined : Math.min(timeoutMs, ceilings.timeoutMs));
                if (current.workspaceKey !== workspaceKey)
                    throw new Error('Codex workspace changed');
                if (turn >= current.effective.maxTurns)
                    throw new Error('Codex guidance limit exceeded');
                return current;
            };
            // A continuation joins the tail so a stream of guidance cannot monopolize a slot.
            while (await acquire(scope, limits, signal)) {
                try {
                    if (signal.aborted)
                        return;
                    const next = await locked(async (team, member, task) => {
                        const sandbox = effectiveSandbox(member, task);
                        const mail = await readCurrentMailboxLocked(root, team, member.name);
                        task.status = 'in_progress';
                        task.updatedAt = Date.now();
                        member.status = 'working';
                        delete member.lastError;
                        await writeTeam(root, team, { signal, onCommit() { } });
                        return { team, member, signature: writeGrant(task), sandbox, mail,
                            prompt: promptFor(team, member, task, mail, d.instructions) };
                    });
                    if (!next || signal.aborted)
                        return;
                    // Recheck the durable request and current owner after all asynchronous preparation.
                    const { team, member, mail, signature, sandbox, prompt } = next;
                    requested = team.limits;
                    timeoutMs = member.timeoutMs;
                    const current = limits();
                    const route = codexRoute(current.codex, member, workspaceKey);
                    if (!route)
                        throw new Error('Invalid Codex route');
                    // A valid owner reduction during preparation can require waiting again.
                    preparing.delete(scope);
                    if (!fits(scope, current, 0)) {
                        let globalCount = busy;
                        let workspaceCount = workspaces.get(workspaceKey) ?? 0;
                        let teamCount = teams.get(scope.teamKey) ?? 0;
                        for (const pending of preparing) {
                            if (pending.order < scope.order)
                                continue;
                            globalCount--;
                            if (pending.workspaceKey === workspaceKey)
                                workspaceCount--;
                            if (pending.teamKey === scope.teamKey)
                                teamCount--;
                        }
                        if (globalCount > current.global.maxConcurrency || workspaceCount > current.ceilings.maxConcurrency
                            || teamCount > current.effective.maxConcurrency)
                            continue;
                    }
                    turn++;
                    const result = await execute({ workspace: workspaceKey, workspaceIdentity: { dev, ino },
                        stateRoot: join(workspaceKey, relative(workspace, root)), signal, sandbox, prompt,
                        model: route.model, effort: route.reasoningEffort,
                        executable: current.codex?.executable || '/usr/bin/codex', timeoutMs: current.effective.timeoutMs });
                    if (signal.aborted)
                        return;
                    const again = await locked(async (team, member, task) => {
                        if (writeGrant(task) !== signature || effectiveSandbox(member, task) !== sandbox)
                            throw new Error('Codex contract changed during execution');
                        const received = mail.map(m => m.id);
                        const pending = await readCurrentMailboxLocked(root, team, member.name);
                        if (signal.aborted)
                            return;
                        if (pending.some(m => !received.includes(m.id))) {
                            // Until terminal validation succeeds the next snapshot must carry
                            // every instruction, including those from earlier CLI turns.
                            task.output = d.summary(result).slice(0, 8000);
                            await writeTeam(root, team);
                            return true;
                        }
                        await d.finish(team, member, task, result);
                        await acknowledgeMailbox(root, team.id, member.name, received);
                        return false;
                    });
                    if (!again)
                        return;
                    scope.order = ++sequence;
                    if (turn >= current.effective.maxTurns)
                        throw new Error('Codex guidance limit exceeded');
                }
                finally {
                    preparing.delete(scope);
                    adjustUsage(scope, -1);
                    pump();
                }
            }
        }
        catch (error) {
            if (signal.aborted)
                return;
            // Arbitrary CLI output, environment and invocation details never enter errors.
            const reason = error instanceof Error && /^Codex [a-zA-Z0-9 ._-]{1,100}$/.test(error.message)
                ? error.message : 'Codex execution or result validation failed';
            await locked(async (team, member, task) => {
                const mail = await readCurrentMailboxLocked(root, team, member.name);
                if (signal.aborted)
                    return;
                if (mail.length) {
                    // Never close an attempt with pending guidance: preserve the mailbox
                    // and the exact attempt for an explicit resume, admitting live peers.
                    member.status = 'idle';
                    member.lastError = reason;
                    const current = team.runtimeControl;
                    if (!current)
                        throw new Error('Missing Codex runtime owner');
                    team.runtimeControl = {
                        status: 'partial', revision: current.revision + 1, epoch: current.epoch,
                        ownerId: current.ownerId, updatedAt: Date.now(),
                        activeMemberNames: team.members.filter(m => m.name !== member.name && m.status === 'working').map(m => m.name),
                        error: 'Codex guidance pending; resume the team to continue',
                    };
                    await writeTeam(root, team);
                    await d.suspended(team, member, task);
                }
                else
                    await d.finish(team, member, task, undefined, reason);
            });
        }
    }
    return (d) => {
        const id = key(d.team, d.member);
        if (closed || !owner.codex?.enabled || jobs.has(id))
            return false;
        const controller = new AbortController();
        const job = { controller, done: Promise.resolve() };
        jobs.set(id, job);
        owned.add(job);
        job.done = perform(d, controller.signal)
            .catch(() => ctx.logger.warn('agent-teams: Codex persistence failed; inspect current attempt'))
            .then(async () => {
            jobs.delete(id);
            if (!closed && !controller.signal.aborted)
                await d.settled();
        })
            .catch(() => ctx.logger.warn('agent-teams: Codex follow-up failed'))
            .finally(() => { owned.delete(job); });
        return true;
    };
}
