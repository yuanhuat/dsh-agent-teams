export const limitFields = ['maxMembers', 'maxConcurrency', 'timeoutMs', 'maxTurns'];
export function limitMinimum(key, memberCount) {
    return key === 'maxMembers' ? Math.max(1, memberCount) : 1;
}
export function validLimit(value, ceiling, minimum = 1) {
    return value === undefined || (Number.isSafeInteger(value) && value >= minimum && (ceiling === undefined || value <= ceiling));
}
/** Forget each edit as it is acknowledged, even if other fields are still dirty. */
export function pendingLimitEdits(saved, edits) {
    const matched = limitFields.filter((key) => edits[key] !== undefined && edits[key] === (saved?.[key] ?? null));
    if (matched.length === 0)
        return edits;
    const remaining = { ...edits };
    for (const key of matched)
        delete remaining[key];
    return remaining;
}
/** Overlay only local edits on the latest snapshot. A cleared field inherits, so omit it from the replacement. */
export function stagedLimits(team, edits) {
    const limits = {};
    let dirty = false;
    let valid = true;
    for (const key of limitFields) {
        const saved = team.limits?.[key];
        const value = edits[key] === undefined ? saved : edits[key] ?? undefined;
        if (value !== saved)
            dirty = true;
        if (value === undefined)
            continue;
        limits[key] = value;
        if (!validLimit(value, team.limitCeilings?.[key], limitMinimum(key, team.members.length)))
            valid = false;
    }
    return { limits, dirty, valid };
}
