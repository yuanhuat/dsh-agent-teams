/**
 * Event-driven shared task scheduler.
 *
 * Claude Code teammates keep polling the shared task list after a turn. DSH
 * continuable agents instead expose explicit idle/running edges, so this
 * scheduler closes the same loop without keeping a polling turn alive: every
 * idle edge and every task-graph mutation attempts one atomic claim and wakes
 * the selected durable member. A resident member that becomes idle while it
 * still owns an open attempt is parked: only an explicit captain reassignment
 * may rotate that capability. Automatic retry is reserved for cold recovery,
 * when this process has not observed the durable owner settle its open attempt.
 * @module dsh-agent-teams/scheduler
 */
import { join } from 'node:path';
import { codexPrompt, codexRunning, needsWriteApproval } from "./codex-runtime.js";
import { deliverToMember, steerCaptainReport } from "./members.js";
import { nearestLiveLead } from "./lineage.js";
import { appendTeamEvent, captainSessionOf } from "./events.js";
import { isCurrentMail, mailboxPrompt } from "./mailbox.js";
import { appendMailbox, createMessage, readMailbox, markMailboxDelivered, discardMailboxMessages, beginTaskAttempt, CAPTAIN_KEY, claimMailboxDelivery, findTeamByParticipant, invalidateTaskAttempt, isTeamSuspended, readTeam, readPendingMailbox, releaseMailboxDelivery, reviewAssigneeError, unsatisfiedDependencies, withTeamLock, writeTeam, } from "./state.js";
import { receiptMarker } from "./context-receipts.js";
import { withoutResidentRules, buildContext, chars, contextPolicy, contextText, dependencyBlock, directInputs, measure, rememberStat } from "./task-context.js";
import { isVerdictKind, taskKindOf, verdictScopePatterns } from "./quality-gates.js";
import { snapshotWorkspacePaths } from "./artifacts.js";
/** Per-dependency output cap in the assignment prompt. */
export const DEPENDENCY_OUTPUT_MAX_CHARS = 1_000;
/** Combined dependency-output budget in the assignment prompt. */
export const DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS = 3_000;
function completionInstructions(kind) {
    return kind === 'review' || kind === 'requirements'
        ? 'A pass requires verdict=pass. Otherwise fail with verdict=needs_revision or reject, and findings [{id,severity,problem,requiredFix,file?,line?}].'
        : 'For completion send acceptanceResults [{criterion,status,evidence}] and commandsRun [{command,status,exitCode,evidence}] in contract order; use passed/failed. Report actual changedPaths (workspace-relative).';
}
/** Public compatibility helper: never walk past the immediate predecessors. */
export function collectCompletedDependencyOutputs(tasks, taskId, warn) {
    const current = tasks.find(t => t.id === taskId);
    return current ? directInputs(tasks, current, warn) : [];
}
export function formatDependencyOutputs(items) {
    return dependencyBlock(items).text || '(none)';
}
function stateRootOf(workspace, config) {
    return join(workspace, config.stateDir);
}
function teamLockKey(stateRoot, teamId) {
    return `team:${stateRoot}:${teamId}`;
}
function liveCaptain(ctx, captainSessionId, supplied) {
    if (supplied !== undefined && supplied.id === captainSessionId)
        return supplied;
    return ctx.agents.get(captainSessionId);
}
function liveMember(ctx, member) {
    return ctx.agents.get(member.id);
}
function isMemberAvailable(ctx, member) {
    if (member.stopping === true)
        return false;
    const live = liveMember(ctx, member);
    return live === undefined || live.status === 'idle';
}
function ownedOpenTask(tasks, memberName) {
    return tasks.find(task => task.assignee === memberName
        && (task.status === 'claimed' || task.status === 'in_progress'));
}
function nextReadyTask(tasks, member) {
    const memberName = member.name;
    const ready = tasks.filter(task => task.status === 'pending'
        && !needsWriteApproval(member, task)
        && task.reassigning !== true
        && unsatisfiedDependencies([...tasks], task.dependencies).length === 0
        && (task.kind !== 'review' || reviewAssigneeError(tasks, task.reviewedTaskId, memberName) === undefined));
    return ready.find(task => task.assignee === memberName)
        ?? ready.find(task => task.assignee === undefined);
}
export function assignmentPrompt(ticket, stateDir, teamId, workOrderWarnings = []) {
    const current = ticket.context;
    const text = current ? contextText(current) : [
        ticket.subject, ticket.description, ticket.kind, ticket.objective, ticket.inScope, ticket.outOfScope,
        ticket.acceptance, ticket.verify, ticket.executionPrompt, ticket.teamDescription, ticket.profileProtocol,
        workOrderWarnings, formatDependencyOutputs(ticket.dependencyOutputs),
    ].filter(Boolean).join('\n');
    const body = [
        'AgentTeams automatic task assignment from the shared task list.',
        'Task: ' + ticket.taskId + (ticket.profileSeedId ? ' [' + ticket.profileSeedId + ']' : '') + ' — ' + (current ? current.assignment.kind : ticket.subject),
        text,
        'Attempt: ' + ticket.attempt + '\nAttempt id: ' + ticket.attemptId,
        'Call agent_teams_claim_task for ' + ticket.taskId + ' then mark in_progress. Use this attempt_id for updates; stop on stale ownership.',
        'Only this task. Report a concise output and optional handoffSummary. Submit required quality evidence in contract order; never self-approve.',
        'For authorized sources use claim_task with context_source, context_field, context_offset and attempt_id. Use refresh_context for full current details.',
        current && current.assignment.kind !== 'work' ? completionInstructions(current.assignment.kind) : '',
    ].filter(Boolean).join('\n');
    if (!current)
        return body;
    const binding = { id: ticket.taskId, attemptId: ticket.attemptId, attempt: ticket.attempt, assignee: ticket.memberName };
    return body + '\n' + receiptMarker(teamId, binding, current.fingerprint, body);
}
/** Install one scheduler and its member activity observer. */
export function installTeamScheduler(ctx, config) {
    const memberQueues = new Map();
    // An idle edge in this process proves that the resident member ended its
    // turn while the current attempt was still open. Remember that capability
    // even after Harness disposes the continuable AgentHandle: later status or
    // graph kicks must keep it parked. A cold process starts with an empty map,
    // so durable open attempts are still recovered after restart.
    const parkedAttempts = new Map();
    const memberQueueKey = (stateRoot, teamId, memberName) => (`${stateRoot}\u0000${teamId}\u0000${memberName}`);
    const serializeMember = async (key, operation) => {
        const previous = memberQueues.get(key) ?? Promise.resolve();
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const tail = previous.then(() => gate);
        memberQueues.set(key, tail);
        await previous;
        try {
            return await operation();
        }
        finally {
            release();
            if (memberQueues.get(key) === tail)
                memberQueues.delete(key);
        }
    };
    const runtime = {
        clearParkedAttempt(memberId) {
            if (memberId !== '')
                parkedAttempts.delete(memberId);
        },
        parkAttempt(memberId, attemptId) {
            if (memberId !== '' && attemptId !== '')
                parkedAttempts.set(memberId, attemptId);
        },
        async kickTeam(workspace, teamId, suppliedCaptain) {
            const stateRoot = stateRootOf(workspace, config);
            const team = await readTeam(stateRoot, teamId);
            if (team === undefined || isTeamSuspended(team) || team.phase === 'staged')
                return;
            const captain = liveCaptain(ctx, team.captainSessionId, suppliedCaptain);
            if (captain === undefined)
                return;
            for (const member of team.members) {
                if (member.status === 'removed')
                    continue;
                await runtime.kickMember(workspace, teamId, member.name, captain);
            }
        },
        async kickMember(workspace, teamId, memberName, suppliedCaptain) {
            const stateRoot = stateRootOf(workspace, config);
            const queueKey = memberQueueKey(stateRoot, teamId, memberName);
            await serializeMember(queueKey, async () => {
                let team = await readTeam(stateRoot, teamId);
                if (team === undefined || isTeamSuspended(team) || team.phase === 'staged')
                    return;
                const captain = liveCaptain(ctx, team.captainSessionId, suppliedCaptain);
                if (captain === undefined)
                    return;
                let member = team.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed');
                if (member === undefined || !isMemberAvailable(ctx, member))
                    return;
                // A mailbox-only fallback is real pending work. Deliver it before a
                // fresh task and acknowledge only after Harness accepts the follow-up.
                // CLI jobs consume guidance under the settlement lock; never send it
                // through the continuable Harness inbox or rotate an active attempt.
                if (member.backend === 'codex' && codexRunning(team, member))
                    return;
                const unread = member.backend === 'codex' ? [] : await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                    const fresh = await readTeam(stateRoot, team.id);
                    if (fresh === undefined)
                        return [];
                    const pending = await readPendingMailbox(stateRoot, fresh.id, member.name);
                    await discardMailboxMessages(stateRoot, fresh.id, member.name, pending.filter(message => !isCurrentMail(fresh, message)).map(message => message.id));
                    const current = pending.filter(message => isCurrentMail(fresh, message));
                    await claimMailboxDelivery(stateRoot, fresh.id, member.name, current.map(message => message.id));
                    return current;
                });
                if (unread.length > 0) {
                    const prompt = mailboxPrompt(team.id, member.name, unread);
                    const signal = new AbortController().signal;
                    const accepted = config.dispatch === undefined
                        ? await deliverToMember(ctx, captain, member.id, prompt, signal, 'steer')
                        : await config.dispatch(captain, team.id, member.name, prompt, signal, 'steer');
                    if (accepted) {
                        await withTeamLock(teamLockKey(stateRoot, team.id), () => (markMailboxDelivered(stateRoot, team.id, member.name, unread.map(message => message.id))));
                    }
                    else {
                        await withTeamLock(teamLockKey(stateRoot, team.id), () => (releaseMailboxDelivery(stateRoot, team.id, member.name, unread.map(message => message.id))));
                    }
                    return;
                }
                const ticket = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                    const fresh = await readTeam(stateRoot, team.id);
                    if (fresh === undefined || isTeamSuspended(fresh) || fresh.phase === 'staged')
                        return undefined;
                    const currentMember = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed');
                    if (currentMember === undefined || !isMemberAvailable(ctx, currentMember))
                        return undefined;
                    const owned = ownedOpenTask(fresh.tasks, currentMember.name);
                    if (currentMember.backend === 'codex' && (owned || codexRunning(fresh, currentMember)))
                        return undefined;
                    // An idle edge observed by this scheduler parks the exact open
                    // capability. Harness may dispose its AgentHandle after settlement,
                    // so registry absence is not evidence that the owner was lost. Keep
                    // the marker sticky across later kicks; only a durable attempt that
                    // this process has not observed is eligible for one cold recovery.
                    const parkedAttemptId = parkedAttempts.get(currentMember.id);
                    const recoverOwned = owned !== undefined
                        && (owned.attemptId === undefined || owned.attemptId !== parkedAttemptId);
                    const candidates = [...fresh.tasks];
                    while (true) {
                        const task = recoverOwned ? owned : owned === undefined
                            ? nextReadyTask(candidates, currentMember)
                            : undefined;
                        if (task === undefined) {
                            if (currentMember.status !== 'idle') {
                                currentMember.status = 'idle';
                                await writeTeam(stateRoot, fresh);
                            }
                            return undefined;
                        }
                        const previousAssignee = task.assignee;
                        const previousStatus = recoverOwned ? task.status : undefined;
                        const previousAttempt = recoverOwned ? task.attempt : undefined;
                        const previousAttemptId = recoverOwned ? task.attemptId : undefined;
                        const previousResult = recoverOwned ? {
                            handoffSummary: task.handoffSummary, contextReads: task.contextReads, pendingContext: task.pendingContext,
                            output: task.output, verdict: task.verdict, findings: task.findings,
                            changedPaths: task.changedPaths, acceptanceResults: task.acceptanceResults, commandsRun: task.commandsRun,
                        } : undefined;
                        // Compose before committing a claim: a blocked handoff must not
                        // consume a generation or strand a newly claimed task.
                        const preview = structuredClone(task);
                        const attemptId = beginTaskAttempt(preview, currentMember.name);
                        const policy = contextPolicy(config.contextConfig ?? {}, workspace);
                        const isCli = currentMember.backend === 'codex';
                        const full = buildContext(fresh, preview, currentMember, policy, workspace, config.executionPrompt);
                        const context = !isCli && !recoverOwned ? withoutResidentRules(full, currentMember, currentMember.id === '') : full;
                        const draft = { taskId: preview.id, memberName, memberId: currentMember.id, attempt: preview.attempt,
                            attemptId, previousAssignee, recoveredOwned: recoverOwned, subject: preview.subject,
                            profileSeedId: preview.profileSeedId, dependencyOutputs: [], context };
                        const payload = isCli ? '' : assignmentPrompt(draft, config.stateDir, fresh.id);
                        const admissionSize = chars(isCli ? codexPrompt(context, memberName, policy.maxReads > 0) : payload);
                        const blocked = context.blockers.join('; ') || (admissionSize > policy.maxPromptChars ? 'Required assignment exceeds maxPromptChars' : '');
                        if (blocked) {
                            if (task.contextBlocked !== blocked) {
                                task.contextBlocked = blocked;
                                await writeTeam(stateRoot, fresh);
                                await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, createMessage(CAPTAIN_KEY, CAPTAIN_KEY, task.id + ': ' + blocked));
                            }
                            if (recoverOwned)
                                return undefined;
                            // Only remove it from consideration for this kick, not the DAG.
                            candidates[candidates.indexOf(task)] = { ...task, reassigning: true };
                            continue;
                        }
                        delete task.contextBlocked;
                        delete task.contextReads;
                        delete task.pendingContext;
                        delete task.handoffSummary;
                        Object.assign(task, preview);
                        // A verdict must be able to say which revision was on disk when it
                        // started, so a review that runs while someone else edits the tree
                        // cannot later claim to have judged stable bytes (issue #161).
                        if (isVerdictKind(taskKindOf(task))) {
                            const scope = verdictScopePatterns(fresh, task);
                            if (scope.length > 0)
                                task.verdictStartSnapshot = snapshotWorkspacePaths(workspace, scope);
                        }
                        // A recovered generation is parked before delivery. This makes each
                        // (member, attempt) recovery idempotent even if every status poll
                        // sees a disposed handle. Fresh pending work remains unparked so a
                        // genuinely lost first delivery can be recovered once.
                        if (recoverOwned)
                            parkedAttempts.set(currentMember.id, attemptId);
                        else
                            parkedAttempts.delete(currentMember.id);
                        currentMember.status = 'working';
                        await writeTeam(stateRoot, fresh);
                        return { ...draft, payload, previousResult, previousStatus, previousAttempt, previousAttemptId };
                    }
                });
                if (ticket === undefined)
                    return;
                const prompt = ticket.payload ?? '';
                const signal = new AbortController().signal;
                const accepted = config.dispatch === undefined
                    ? await deliverToMember(ctx, captain, ticket.memberId, prompt, signal)
                    : await config.dispatch(captain, team.id, ticket.memberName, prompt, signal, 'queue', ticket.attemptId);
                if (accepted) {
                    if (prompt)
                        await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                            const fresh = await readTeam(stateRoot, team.id);
                            const task = fresh?.tasks.find(t => t.id === ticket.taskId && t.attemptId === ticket.attemptId);
                            if (!fresh || !task)
                                return;
                            rememberStat(task, measure(prompt, task, 'dsh', 'assignment', ticket.context));
                            await writeTeam(stateRoot, fresh);
                        });
                    return;
                }
                // Roll back only our exact failed dispatch. A concurrent captain
                // handoff has already changed the capability and wins.
                await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
                    const fresh = await readTeam(stateRoot, team.id);
                    if (fresh === undefined)
                        return;
                    const task = fresh.tasks.find(candidate => candidate.id === ticket.taskId);
                    if (task?.attemptId !== ticket.attemptId)
                        return;
                    if (prompt)
                        rememberStat(task, { ...measure(prompt, task, 'dsh', 'assignment', ticket.context), delivery: 'failed' });
                    if (ticket.recoveredOwned && ticket.previousStatus !== undefined && ticket.previousAttemptId !== undefined) {
                        // Recovery delivery failed. Restore the durable generation instead
                        // of returning it to pending, then keep it parked so later status
                        // kicks cannot spend an unbounded sequence of fresh attempts.
                        task.status = ticket.previousStatus;
                        task.assignee = ticket.previousAssignee;
                        task.attempt = ticket.previousAttempt;
                        task.attemptId = ticket.previousAttemptId;
                        Object.assign(task, ticket.previousResult);
                        parkedAttempts.set(ticket.memberId, ticket.previousAttemptId);
                    }
                    else {
                        task.status = 'pending';
                        task.assignee = ticket.previousAssignee;
                        task.attemptId = undefined;
                        parkedAttempts.delete(ticket.memberId);
                    }
                    task.handoffId = undefined;
                    task.reassigning = false;
                    task.updatedAt = Date.now();
                    const currentMember = fresh.members.find(candidate => candidate.name === ticket.memberName);
                    if (currentMember !== undefined && currentMember.status !== 'removed')
                        currentMember.status = 'idle';
                    await writeTeam(stateRoot, fresh);
                });
            });
        },
    };
    const notifyParkedAttempt = async (stateRoot, teamId, agent) => {
        const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
            const fresh = await readTeam(stateRoot, teamId);
            const current = fresh?.members.find(candidate => candidate.id === agent.id && candidate.status !== 'removed');
            if (fresh === undefined || current === undefined || current.status !== 'idle'
                || isTeamSuspended(fresh) || fresh.phase === 'staged' || current.stopping === true)
                return;
            const owned = ownedOpenTask(fresh.tasks, current.name);
            if (owned?.attemptId === undefined || owned.attemptId !== parkedAttempts.get(agent.id)
                || owned.reassigning === true)
                return;
            // Mail history, not the process-local park marker, dedupes notices
            // across acknowledgement, re-parking and scheduler replacement.
            const id = `parked-attempt:${JSON.stringify([current.id, owned.id, owned.attemptId])}`;
            const inbox = await readMailbox(stateRoot, fresh.id, CAPTAIN_KEY);
            if (inbox.some(item => item.id === id))
                return;
            const content = `Member "${current.name}" is idle with open task ${owned.id}`
                + ` (attempt ${owned.attempt ?? 1}, attempt_id ${owned.attemptId}).`
                + ' Scheduling is parked; use agent_teams_reassign_task to resume.';
            const message = {
                ...createMessage(current.name, CAPTAIN_KEY, content),
                id,
                sourceTaskId: owned.id,
                sourceAttemptId: owned.attemptId,
                sourceTaskStatus: owned.status,
                deliveryClaimedAt: Date.now(),
            };
            await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, message);
            appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, agent.session), 'agent-teams/message-sent', {
                teamId: fresh.id,
                messageId: message.id,
                from: current.name,
                to: CAPTAIN_KEY,
                content: message.content,
                ts: message.ts,
            });
            return { captainSessionId: fresh.captainSessionId, members: fresh.members, memberName: current.name, message };
        });
        // A steer may synchronously start a turn; all host calls stay outside the lock.
        if (prepared !== undefined) {
            const captain = nearestLiveLead(ctx, prepared);
            const delivered = captain !== undefined && steerCaptainReport(captain, prepared.memberName, prepared.message.content, mailboxPrompt(teamId, CAPTAIN_KEY, [prepared.message]));
            await withTeamLock(teamLockKey(stateRoot, teamId), () => delivered
                ? markMailboxDelivered(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id])
                : releaseMailboxDelivery(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id]));
        }
    };
    const syncMemberStatus = async (agent, status) => {
        const workspace = agent.session.header.cwd ?? process.cwd();
        const stateRoot = stateRootOf(workspace, config);
        const located = await findTeamByParticipant(stateRoot, agent.id);
        if (located === undefined) {
            parkedAttempts.delete(agent.id);
            return;
        }
        if (located.captainSessionId === agent.id) {
            // Captain takeover is scoped to the captain's current turn. Unlike a
            // durable member, the captain has no scheduler lane that can resume an
            // abandoned attempt later. Returning unfinished captain-owned work to
            // the shared pool on the idle edge prevents it from becoming a
            // permanently parked `claimed` task after the captain answers, is
            // interrupted, or the user switches conversations.
            if (status === 'running')
                return;
            let requeued = false;
            await withTeamLock(teamLockKey(stateRoot, located.id), async () => {
                const fresh = await readTeam(stateRoot, located.id);
                if (fresh === undefined || fresh.captainSessionId !== agent.id || isTeamSuspended(fresh))
                    return;
                for (const task of fresh.tasks) {
                    if (task.assignee !== CAPTAIN_KEY
                        || task.status === 'completed'
                        || task.status === 'failed'
                        || task.status === 'cancelled')
                        continue;
                    invalidateTaskAttempt(task);
                    task.reassigning = false;
                    requeued = true;
                }
                if (requeued)
                    await writeTeam(stateRoot, fresh);
            });
            if (requeued)
                await runtime.kickTeam(workspace, located.id, agent);
            return;
        }
        const member = located.members.find(candidate => candidate.id === agent.id && candidate.status !== 'removed');
        if (member === undefined) {
            parkedAttempts.delete(agent.id);
            return;
        }
        await withTeamLock(teamLockKey(stateRoot, located.id), async () => {
            const fresh = await readTeam(stateRoot, located.id);
            const current = fresh?.members.find(candidate => candidate.id === agent.id && candidate.status !== 'removed');
            if (fresh === undefined || current === undefined)
                return;
            const next = status === 'running' ? 'working' : 'idle';
            // Guidance can wake the member without replacing its parked attempt.
            if (next === 'idle') {
                const owned = ownedOpenTask(fresh.tasks, current.name);
                if (owned?.attemptId === undefined)
                    parkedAttempts.delete(agent.id);
                else
                    parkedAttempts.set(agent.id, owned.attemptId);
            }
            if (next === 'working' && current.lastError !== undefined) {
                delete current.lastError;
                current.status = next;
                await writeTeam(stateRoot, fresh);
                return;
            }
            if (current.status === next)
                return;
            current.status = next;
            await writeTeam(stateRoot, fresh);
        });
        if (status === 'idle') {
            await runtime.kickMember(workspace, located.id, member.name);
            // Wait for the member lane before deciding whether its attempt stayed parked.
            await notifyParkedAttempt(stateRoot, located.id, agent);
        }
    };
    ctx.on('agent/status', ({ agent, status }) => {
        void syncMemberStatus(agent, status).catch((error) => {
            ctx.logger.warn(`agent-teams: member status scheduling failed for ${agent.id}: ${String(error)}`);
        });
    });
    return runtime;
}
