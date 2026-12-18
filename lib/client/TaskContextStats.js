import { jsxs as _jsxs, jsx as _jsx } from "react/jsx-runtime";
import css from './TaskContextStats.module.css';
const RECENT_EVENTS = 5;
const eventKinds = ['assignment', 'claim', 'lookup', 'continuation', 'resume'];
const counters = [
    'contractChars', 'rulesChars', 'dependencyChars', 'evidenceChars', 'guidanceChars',
    'protocolChars', 'lookupChars', 'directCount', 'truncatedCount',
];
/** Only display host counters. Session telemetry cannot attribute usage to a task or turn. */
export function TaskContextStats({ stats, t }) {
    const recent = Array.isArray(stats)
        ? stats.slice(-RECENT_EVENTS).filter(stat => stat !== null && typeof stat === 'object').reverse()
        : [];
    if (recent.length === 0) {
        return _jsxs("div", { className: css.panel, "data-context-stats": true, children: [t('context.title'), " \u00B7 ", t('context.empty')] });
    }
    return (_jsxs("details", { className: css.panel, "data-context-stats": true, children: [_jsxs("summary", { children: [_jsx("strong", { children: t('context.title') }), " \u00B7 ", t('context.recent', { count: recent.length })] }), _jsxs("p", { children: [t('context.measure'), " ", t('context.usage')] }), _jsx("ol", { className: css.events, tabIndex: 0, "aria-label": t('context.title'), children: recent.map((stat, index) => (_jsx(ContextEvent, { stat: stat, t: t }, `${stat.at}:${index}`))) })] }));
}
function ContextEvent({ stat, t }) {
    const missing = t('context.missing');
    const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : missing;
    const flag = (value) => typeof value === 'boolean' ? t(value ? 'context.yes' : 'context.no') : missing;
    const backend = stat.backend === 'codex' ? 'Codex' : stat.backend === 'dsh' ? 'DSH' : missing;
    const kind = eventKinds.includes(stat.kind) ? t(`context.${stat.kind}`) : missing;
    const date = new Date(stat.at);
    return (_jsxs("li", { children: [_jsxs("div", { className: css.heading, children: [_jsxs("strong", { children: [backend, " \u00B7 ", kind] }), _jsx("span", { children: t('context.event', { attempt: count(stat.attempt), turn: count(stat.turn) }) }), Number.isFinite(stat.at) && Number.isFinite(date.getTime())
                        ? _jsx("time", { dateTime: date.toISOString(), children: date.toLocaleString() })
                        : missing, stat.delivery && _jsx("span", { children: t(`context.${stat.delivery}`) }), _jsx("strong", { className: css.total, children: t('context.total', { count: count(stat.totalChars) }) })] }), _jsxs("dl", { className: css.metrics, children: [counters.map(field => (_jsxs("div", { children: [_jsx("dt", { children: t(`context.${field}`) }), _jsx("dd", { children: count(stat[field]) })] }, field))), _jsxs("div", { children: [_jsx("dt", { children: t('context.omitted') }), _jsx("dd", { children: missing })] }), _jsxs("div", { children: [_jsx("dt", { children: t('context.reused') }), _jsx("dd", { children: flag(stat.reused) })] }), _jsxs("div", { children: [_jsx("dt", { children: t('context.overBudget') }), _jsx("dd", { "data-warning": stat.overBudget === true, children: flag(stat.overBudget) })] })] })] }));
}
