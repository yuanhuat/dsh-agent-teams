/** Scrub BEFORE clipping. A capability can otherwise straddle a page or a
 * head/tail boundary. Team IDs and public task IDs are not capabilities. */
export function memberText(team) {
    const ids = new Set();
    for (const t of team.tasks) {
        for (const id of [t.attemptId, t.handoffId, t.handoffFromMemberId])
            if (id)
                ids.add(id);
        for (const e of t.supplementalEvidence ?? [])
            if (e.attemptId)
                ids.add(e.attemptId);
    }
    // Session IDs in older fixtures can be single letters. Match short session
    // names only as whole fields; host session keys are opaque identifiers.
    for (const id of [team.captainSessionId, ...team.members.map(m => m.id)])
        if (id?.length >= 12)
            ids.add(id);
    const keys = [...ids].sort((a, b) => b.length - a.length);
    return (text) => {
        for (const id of keys)
            if (text.includes(id))
                text = text.replaceAll(id, '[redacted]');
        return text;
    };
}
