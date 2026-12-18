import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { validLimit } from "./execution-limits.js";
export function ExecutionLimitField({ name, value, effective, ceiling, minimum = 1, onChange, t }) {
    const valid = validLimit(value, ceiling, minimum);
    return (_jsxs("label", { children: [t(`limits.${name}`), _jsx("input", { name: name, type: "number", inputMode: "numeric", min: minimum, max: ceiling, step: 1, placeholder: t('limits.inherit'), value: Number.isNaN(value) ? '' : value ?? '', "aria-invalid": !valid, onChange: ({ currentTarget }) => {
                    // Browsers also report an empty value for incomplete numbers such as "1e".
                    const empty = currentTarget.value === '' && !currentTarget.validity.badInput;
                    onChange(empty ? undefined : currentTarget.valueAsNumber);
                } }), (effective !== undefined || ceiling !== undefined) && (_jsxs("small", { children: [effective !== undefined && t('limits.effective', { value: effective }), effective !== undefined && ceiling !== undefined && ' · ', ceiling !== undefined && t('limits.ceiling', { value: ceiling })] })), !valid && _jsx("small", { role: "alert", children: t('limits.invalid', { minimum }) })] }));
}
