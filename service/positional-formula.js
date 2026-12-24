/**
 * Formulas for fix steps (#405, R8): "heading + 30", "depth_m * 0.3048", "position.heading".
 *
 * A biologist writes a formula on the Fixes step; it is stored as text and worked out again on
 * every run, so it has to be safe to run with no person watching. Nothing here runs code: the text
 * is read by a small parser into a tree of numbers, names, operators and a fixed list of functions,
 * and only that tree is worked out. A name or function that is not on the lists is refused when
 * the fix is recorded, with a sentence saying which.
 *
 * Names a formula may use:
 * - a column of the reading being changed: `heading`, `depth_m`, `x`...;
 * - the same column on the reading before or after it in time: `prev.heading`, `next.depth_m`;
 * - a column of the other kind of reading at the same moment (within a second): `position.heading`
 *   is the tracking fix's heading (the SM log's compass), `sensors.depth_m` the OSD's depth.
 *
 * Operators: + - * / % (remainder), comparisons (< <= > >= == !=, giving 1 or 0), && ||, and
 * parentheses. Functions: abs, round(x[, places]), floor, ceil, min, max, sqrt, wrap360, if(c, a, b).
 *
 * A formula that cannot be worked out for a reading -- a name with no value, a division by 0 --
 * gives no value, which clears the column so processing fills it.
 *
 * @fileoverview A safe formula language for positional fix steps.
 * @module service/positional-formula
 */

'use strict';

const FUNCTIONS = {
    abs: [1, 1, Math.abs],
    round: [1, 2, (x, p = 0) => { const f = 10 ** p; return Math.round(x * f) / f; }],
    floor: [1, 1, Math.floor],
    ceil: [1, 1, Math.ceil],
    min: [1, 20, Math.min],
    max: [1, 20, Math.max],
    sqrt: [1, 1, Math.sqrt],
    wrap360: [1, 1, (x) => ((x % 360) + 360) % 360],
    if: [3, 3, (c, a, b) => (c ? a : b)],
};
const PREFIXES = ['prev', 'next', 'position', 'sensors'];

/** The text as tokens: numbers, names (with dots), operators and punctuation. */
function tokens(text) {
    const out = [];
    const re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)|(<=|>=|==|!=|&&|\|\||[-+*/%<>(),]))/y;
    let i = 0;
    const s = String(text ?? '');
    while (i < s.length) {
        if (/^\s*$/.test(s.slice(i))) break;
        re.lastIndex = i;
        const m = re.exec(s);
        if (!m) throw new Error(`MARP cannot read the formula from "${s.slice(i).trim().slice(0, 12)}".`);
        if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
        else if (m[2] !== undefined) out.push({ t: 'name', v: m[2] });
        else out.push({ t: 'op', v: m[3] });
        i = re.lastIndex;
    }
    return out;
}

const BINARY = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };

/** The formula as a tree. Throws a plain sentence when it cannot be read. */
function parse(text) {
    const ts = tokens(text);
    if (!ts.length) throw new Error('Write the formula, for example "heading + 30".');
    let k = 0;
    const peek = () => ts[k];
    const take = (v) => { const t = ts[k]; if (!t || (v && t.v !== v)) throw new Error(v ? `The formula is missing "${v}".` : 'The formula ends too soon.'); k += 1; return t; };
    function primary() {
        const t = take();
        if (t.t === 'num') return { num: t.v };
        if (t.v === '(') { const e = expr(0); take(')'); return e; }
        if (t.v === '-') return { neg: primary() };
        if (t.v === '+') return primary();
        if (t.t === 'name') {
            if (peek()?.v === '(') {
                take('(');
                const args = [];
                if (peek()?.v !== ')') { args.push(expr(0)); while (peek()?.v === ',') { take(','); args.push(expr(0)); } }
                take(')');
                return { call: t.v, args };
            }
            return { name: t.v };
        }
        throw new Error(`"${t.v}" cannot go there in the formula.`);
    }
    function expr(min) {
        let left = primary();
        while (peek() && peek().t === 'op' && BINARY[peek().v] !== undefined && BINARY[peek().v] > min) {
            const op = take().v;
            left = { op, a: left, b: expr(BINARY[op]) };
        }
        return left;
    }
    const tree = expr(0);
    if (k < ts.length) throw new Error(`"${ts[k].v}" cannot go there in the formula.`);
    return tree;
}

/** Every name and function a tree uses. */
function used(tree, out = { names: new Set(), calls: new Set() }) {
    if (tree.name) out.names.add(tree.name);
    if (tree.call) { out.calls.add(tree.call); tree.args.forEach((a) => used(a, out)); }
    if (tree.neg) used(tree.neg, out);
    if (tree.op) { used(tree.a, out); used(tree.b, out); }
    return out;
}

/**
 * What is wrong with a formula, in a sentence, or null.
 *
 * @param {string} text
 * @param {string[]} columns - Columns of the reading being changed.
 * @param {string[]} otherColumns - Columns of the other kind of reading.
 * @param {string} otherKind - 'position' or 'sensors': the prefix for the other kind.
 */
function formulaProblem(text, columns, otherColumns, otherKind) {
    let tree;
    try { tree = parse(text); } catch (e) { return e.message; }
    const { names, calls } = used(tree);
    for (const c of calls) {
        const f = FUNCTIONS[c];
        if (!f) return `"${c}" is not a function MARP knows. It knows ${Object.keys(FUNCTIONS).join(', ')}.`;
    }
    const check = (n) => {
        const [a, b] = n.split('.');
        if (b === undefined) return columns.includes(a) ? null : `"${a}" is not a reading of this kind.`;
        if (a === 'prev' || a === 'next') return columns.includes(b) ? null : `"${b}" is not a reading of this kind.`;
        if (a === otherKind) return otherColumns.includes(b) ? null : `"${b}" is not a ${otherKind} reading.`;
        return PREFIXES.includes(a) ? `"${a}." means this same kind of reading here; write "${b}" on its own.` : `"${a}." is not something a formula can look at. Use prev., next. or ${otherKind}.`;
    };
    for (const n of names) { const p = check(n); if (p) return p; }
    const arity = (t) => {
        if (t.call) {
            const [lo, hi] = FUNCTIONS[t.call];
            if (t.args.length < lo || t.args.length > hi) return `${t.call} takes ${lo === hi ? lo : `${lo} to ${hi}`} value${hi === 1 ? '' : 's'}.`;
            for (const a of t.args) { const p = arity(a); if (p) return p; }
        }
        if (t.neg) return arity(t.neg);
        if (t.op) return arity(t.a) || arity(t.b);
        return null;
    };
    return arity(tree);
}

/**
 * Work a tree out. `look(name)` gives a name's value, or null when there is none.
 *
 * @returns {number|null} null when any value it needs is missing or the result is not a number.
 */
function evaluate(tree, look) {
    const ev = (t) => {
        if (t.num !== undefined) return t.num;
        if (t.name) { const v = look(t.name); return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v); }
        if (t.neg) { const v = ev(t.neg); return v === null ? null : -v; }
        if (t.call) {
            const args = t.args.map(ev);
            if (args.some((a) => a === null)) return null;
            return FUNCTIONS[t.call][2](...args);
        }
        const a = ev(t.a);
        const b = ev(t.b);
        if (a === null || b === null) return null;
        switch (t.op) {
            case '+': return a + b; case '-': return a - b; case '*': return a * b;
            case '/': return b === 0 ? null : a / b; case '%': return b === 0 ? null : a % b;
            case '<': return a < b ? 1 : 0; case '<=': return a <= b ? 1 : 0; case '>': return a > b ? 1 : 0; case '>=': return a >= b ? 1 : 0;
            case '==': return a === b ? 1 : 0; case '!=': return a !== b ? 1 : 0;
            case '&&': return a && b ? 1 : 0; case '||': return a || b ? 1 : 0;
            default: return null;
        }
    };
    const v = ev(tree);
    return v === null || !Number.isFinite(v) ? null : v;
}

module.exports = { FUNCTIONS, parse, used, formulaProblem, evaluate };
