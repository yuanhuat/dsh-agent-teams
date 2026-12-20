/** Mandatory, unbudgeted quality evidence for one authorized assignment. */
import { statSync } from 'node:fs';
import { readArtifactScopes } from "./artifacts.js";
import { evaluateQualityCompletion, isArtifactDigest, isDefaultExcludedPath, isQualityKind, isVerdictKind, normalizeWorkspacePath, reviewAssigneeError, taskKindOf, verdictAuditNotes, verificationTarget, } from "./quality-gates.js";
function implementation(task) {
    return task?.kind === 'implementation' || task?.kind === 'repair';
}
// Unlike a generic dependency, a missing explicit target cannot be replaced
// by another implementation that happened to be an input to the same gate.
function targetOf(gate, index, unique = false) {
    if (gate.kind === 'verification' && (unique || gate.status === 'failed'))
        return verificationTarget(gate, index);
    const id = gate.reviewedTaskId ?? gate.sourceTaskId;
    if (id !== undefined)
        return index.get(id);
    let target;
    for (const dependency of gate.dependencies) {
        const item = index.get(dependency);
        if (!implementation(item))
            continue;
        // reviewedTargetOf binds the first implementation. Inference for a
        // failed gate (which never closed with a binding) needs a unique target.
        if (!unique)
            return item;
        if (target && target !== item)
            return undefined;
        target = item;
    }
    return target;
}
// Failed gates normally have no closing binding. A completed task is
// immutable. Establish it was already complete when this gate started via
// readiness, a claim snapshot or a strictly earlier completion timestamp.
function hasAttemptBinding(gate, target, index) {
    if (target.status !== 'completed' || target.id === gate.id)
        return false;
    // A recorded binding still needs a separate comparison with today's attempt.
    if (gate.reviewedAttempt !== undefined)
        return true;
    if (target.updatedAt > gate.updatedAt)
        return false;
    if (target.updatedAt < gate.createdAt)
        return true;
    const start = gate.verdictStartSnapshot?.at;
    if (start !== undefined)
        return target.updatedAt <= start && start <= gate.updatedAt;
    return gate.dependencies.some(id => {
        if (id === target.id)
            return true;
        // A planned review can depend on verification instead of implementation.
        const check = index.get(id);
        return check?.kind === 'verification' && check.status === 'completed'
            && target.updatedAt <= check.updatedAt && check.updatedAt <= gate.updatedAt
            && check.dependencies.includes(target.id)
            && (check.reviewedAttempt === undefined || check.reviewedAttempt === (target.attempt ?? 0))
            && targetOf(check, index, true) === target;
    });
}
/** Resolve all requested findings together. Never splice several guesses
 * into a legacy repair, or fall back to guessing after an explicit mismatch. */
export function repairGates(task, index) {
    const source = index.get(task.sourceTaskId ?? '');
    if (!implementation(source) || source.id === task.id || source.status !== 'completed'
        || (task.reviewedTaskId !== undefined && task.reviewedTaskId !== source.id)
        || (task.reviewedAttempt !== undefined && task.reviewedAttempt !== (source.attempt ?? 0)))
        return;
    const ids = new Set(task.sourceFindingIds);
    const declared = new Set(task.findingSourceTaskIds);
    const explicit = declared.size > 0;
    if (!explicit && !ids.size)
        return;
    const candidates = explicit ? [...declared].map(id => index.get(id)) : index.values();
    const found = new Set();
    const gates = [];
    for (const gate of candidates) {
        if (!gate || gate.status !== 'failed' || (gate.kind !== 'review' && gate.kind !== 'verification')
            || targetOf(gate, index, true) !== source) {
            if (explicit)
                return;
            continue;
        }
        const matches = (gate.findings ?? []).filter(f => !f.resolved && ids.has(f.id));
        // Automatic verification failures can have only failed checks, no findings.
        const checksOnly = explicit && !ids.size && gate.kind === 'verification'
            && !gate.findings?.some(f => !f.resolved);
        if (!matches.length && !checksOnly) {
            if (explicit)
                return;
            continue;
        }
        if (gate.reviewedTaskId && gate.sourceTaskId && gate.reviewedTaskId !== gate.sourceTaskId)
            return;
        if (gate.verdict === 'pass' || gate.updatedAt > task.createdAt || !hasAttemptBinding(gate, source, index)
            || (gate.reviewedAttempt !== undefined && gate.reviewedAttempt !== (source.attempt ?? 0)))
            return;
        if (!explicit && gates.length)
            return;
        for (const finding of matches) {
            if (found.has(finding.id))
                return;
            found.add(finding.id);
        }
        gates.push(gate);
    }
    return gates.length && found.size === ids.size ? gates : undefined;
}
function relevantDependency(task, input) {
    switch (task.kind) {
        case 'requirements':
        case 'implementation': return input.kind === 'requirements';
        case 'verification':
        case 'review': return implementation(input) || isVerdictKind(input.kind);
        case 'integration': return isQualityKind(input.kind);
        default: return false;
    }
}
function counts(results) {
    if (!results)
        return undefined;
    const passed = results.filter(item => item.status === 'passed').length;
    return { passed, failed: results.length - passed };
}
function visiblePath(path) {
    const normalized = normalizeWorkspacePath(path);
    return normalized !== undefined && !isDefaultExcludedPath(normalized);
}
function digests(artifacts) {
    return artifacts?.filter(item => visiblePath(item.path))
        .map(({ path, present, sha256, unreadable }) => ({ path, present, sha256, unreadable }));
}
function gateProblem(gate, target, index) {
    if (gate.status !== 'completed')
        return 'gate has not completed';
    const result = evaluateQualityCompletion(gate, { status: 'completed' });
    if (!result.ok)
        return result.error;
    if (gate.kind === 'review') {
        if (!implementation(target))
            return 'missing or ambiguous reviewed implementation';
        if (reviewAssigneeError([target], target.id, gate.assignee))
            return 'independent review required';
    }
    if (!target && (gate.reviewedTaskId || gate.sourceTaskId || gate.reviewedAttempt !== undefined)) {
        return 'missing or ambiguous reviewed target';
    }
    if (target && !hasAttemptBinding(gate, target, index))
        return 'unconfirmed target attempt';
    const recorded = gate.reviewedArtifacts ?? [];
    if (recorded.some(a => !visiblePath(a.path) || a.unreadable || !isArtifactDigest(a))
        || gate.reviewedScope?.some(path => !visiblePath(path)))
        return 'unverifiable artifact or scope';
    if (!recorded.length && (gate.reviewedScope?.length || (target && gate.reviewedAttempt === undefined))) {
        return 'missing revision evidence';
    }
    const paths = new Set(recorded.map(a => a.path));
    if (target?.changedPaths?.some(path => !paths.has(normalizeWorkspacePath(path) ?? ''))) {
        return 'missing tested artifact digest';
    }
}
// These are the metadata drift cases which the delivery rules allow a
// subsequent sound verdict to cover. A lone stale gate needs no disk read.
function knownDrift(gate, target) {
    if (target && gate.reviewedAttempt !== undefined && gate.reviewedAttempt !== (target.attempt ?? 0)) {
        return 'stale target attempt';
    }
    if (gate.reviewedGaps?.length)
        return 'incomplete reviewed scope';
    if (gate.reviewedDuringDrift?.length)
        return 'workspace drift during judgment';
}
// Audit only the required gates. The shared reader hashes overlapping scopes
// once per call. The delivery rules decide whether a later, covering gate can
// supersede drift. Neither unrelated passes nor their gaps enter this audit.
function auditRequired(team, gates, index, workspace, problems, superseded) {
    let reads;
    try {
        // Otherwise a missing root could confirm a record of an absent file.
        if (!workspace || !statSync(workspace).isDirectory())
            throw new Error('missing workspace');
        // Keep the same expansion limit per scope as at gate close.
        reads = readArtifactScopes(workspace, [
            ...gates.map(g => g.reviewedArtifacts?.map(a => a.path) ?? []),
            ...gates.map(g => g.reviewedScope ?? []),
        ]);
    }
    catch {
        for (const gate of gates)
            problems.set(gate.id, 'workspace unavailable for artifact verification');
        return;
    }
    if (reads.some(read => read.gaps.length || read.artifacts.some(a => a.unreadable))) {
        for (const gate of gates)
            problems.set(gate.id, 'incomplete workspace audit');
        return;
    }
    const related = new Set(gates);
    for (const gate of gates) {
        const target = targetOf(gate, index);
        if (implementation(target))
            related.add(target);
    }
    const notes = verdictAuditNotes({ ...team, tasks: [...related] }, {
        artifacts: reads.slice(0, gates.length).flatMap(read => read.artifacts),
        expandedScope: reads.slice(gates.length).flatMap(read => read.artifacts),
    });
    for (const note of notes) {
        if (note.level === 'blocker') {
            // Keep a concise known reason instead of forwarding raw drift records.
            if (!problems.has(note.taskId))
                problems.set(note.taskId, note.message);
        }
        else {
            problems.delete(note.taskId);
            superseded.add(note.taskId);
        }
    }
}
function freshness(input, problem, superseded, integration) {
    if (input.status !== 'completed')
        return 'historical';
    if (problem)
        return 'invalid';
    if (superseded)
        return 'superseded';
    if (!input.reviewedArtifacts?.length)
        return 'recorded';
    return integration ? 'current' : 'unchecked';
}
/**
 * Only `evidence` is member-facing. `sources` holds host-side task references
 * for the caller's bounded handoff projection, never a serialization payload.
 * The caller owns authorization, readiness, contract warnings and delivery.
 */
export function evidenceFor(team, task, workspace) {
    const sources = [];
    const blockers = [];
    const explicit = new Set([task.reviewedTaskId, task.sourceTaskId, ...(task.findingSourceTaskIds ?? [])]
        .filter((id) => id !== undefined && id !== task.id));
    if (!explicit.size && task.kind !== 'repair' && (!isQualityKind(task.kind) || !task.dependencies.length)) {
        return { sources, evidence: '', blockers };
    }
    const index = new Map(team.tasks.map(item => [item.id, item]));
    if (task.kind === 'repair') {
        const gates = repairGates(task, index);
        if (!gates) {
            blockers.push(`${task.id}: missing, stale or ambiguous repair evidence. Ask the captain to bind findingSourceTaskIds and sourceFindingIds to the failed gate for the same source attempt.`);
            return { sources, evidence: '', blockers };
        }
        for (const gate of gates)
            explicit.add(gate.id);
    }
    const integration = task.kind === 'integration';
    for (const id of explicit) {
        const item = index.get(id);
        if (item)
            sources.push(item);
        else if (integration)
            blockers.push(`${task.id}: missing required evidence ${id}`);
    }
    const inputs = new Set(sources);
    for (const id of task.dependencies) {
        const input = index.get(id);
        if (input && id !== task.id && input.status === 'completed' && relevantDependency(task, input))
            inputs.add(input);
    }
    const problems = new Map();
    const superseded = new Set();
    const audit = [];
    const drifted = [];
    for (const input of inputs) {
        if (!isVerdictKind(input.kind))
            continue;
        const target = targetOf(input, index);
        const problem = gateProblem(input, target, index);
        if (problem) {
            problems.set(input.id, problem);
            continue;
        }
        const drift = knownDrift(input, target);
        if (drift) {
            problems.set(input.id, drift);
            drifted.push(input);
        }
        else if (integration && input.reviewedArtifacts?.length)
            audit.push(input);
    }
    if (integration) {
        if (audit.length)
            auditRequired(team, [...audit, ...drifted], index, workspace, problems, superseded);
        for (const [id, problem] of problems)
            blockers.push(`${task.id} requires ${id}: ${problem}. Re-check the required gate.`);
    }
    const requested = new Set(task.sourceFindingIds);
    const rows = [];
    for (const input of inputs) {
        const gate = isVerdictKind(input.kind);
        const target = gate ? targetOf(input, index) : undefined;
        const issues = task.kind === 'repair' && !gate ? undefined : input.findings;
        const findings = issues?.filter(f => !f.resolved && (!requested.size || requested.has(f.id)))
            .map(({ id, severity, problem, requiredFix, file, line }) => ({
            id, severity, problem, requiredFix, file: file && visiblePath(file) ? file : undefined, line,
        }));
        if (!isQualityKind(input.kind) && !findings?.length)
            continue;
        const problem = problems.get(input.id);
        rows.push({
            id: input.id, kind: taskKindOf(input), status: input.status, attempt: input.attempt ?? null,
            round: input.round, revision: input.revisions?.length ?? 0,
            ...(gate ? {
                verdict: input.verdict ?? null, target: target?.id ?? input.reviewedTaskId ?? input.sourceTaskId,
                reviewedAttempt: input.reviewedAttempt ?? null,
                targetAttempt: target?.attempt, artifacts: digests(input.reviewedArtifacts),
                freshness: freshness(input, problem, superseded.has(input.id), integration),
                problem,
            } : {}),
            acceptance: counts(input.acceptanceResults), commands: counts(input.commandsRun),
            findings: findings?.length ? findings : undefined,
        });
    }
    return { sources, evidence: rows.length ? JSON.stringify(rows) : '', blockers };
}
