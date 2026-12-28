// Reads a GitHub Actions `if:` with what we know before a run. Answers true, false, or undefined for "depends".
const TOKEN = /\s*(?:(&&|\|\||==|!=|<=|>=|[<>!(),[\]])|'((?:[^']|'')*)'|(-?\d+(?:\.\d+)?)|([A-Za-z_*][\w.*-]*))/y

function tokens(s) {
  const out = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < s.length) {
    const at = TOKEN.lastIndex
    const m = TOKEN.exec(s)
    if (!m) { if (!s.slice(at).trim()) break; throw new Error('unreadable') }
    out.push(m[1] ? { op: m[1] } : m[2] !== undefined ? { str: m[2].replaceAll("''", "'") } : m[3] ? { num: +m[3] } : { id: m[4] })
  }
  return out
}

const low = (v) => (typeof v === 'string' ? v.toLowerCase() : v)
const truthy = (v) => (v === undefined ? undefined : Boolean(v))
const both = (f) => (...a) => (a.some((x) => x === undefined) ? undefined : f(...a.map(low)))
const CALL = {
  contains: both((a, b) => (Array.isArray(a) ? a.map(low).includes(b) : String(a).includes(String(b)))),
  startswith: both((a, b) => String(a).startsWith(String(b))),
  endswith: both((a, b) => String(a).endsWith(String(b))),
  fromjson: (a) => { try { return a === undefined ? undefined : JSON.parse(a) } catch { return undefined } },
  always: () => true, success: () => true, cancelled: () => false, failure: () => undefined,
}

export function evaluate(expr, known) {
  if (expr === undefined || expr === null) return true
  if (typeof expr === 'boolean') return expr
  const text = String(expr).replace(/\$\{\{([\s\S]*?)\}\}/g, '($1)')
  let t, i = 0
  try { t = tokens(text) } catch { return undefined }
  const is = (op) => t[i]?.op === op && (i++, true)
  const or = () => { let a = and(); while (is('||')) { const b = and(); a = truthy(a) === true || truthy(b) === true ? (truthy(a) ? a : b) : a === undefined || b === undefined ? undefined : b } return a }
  const and = () => { let a = eq(); while (is('&&')) { const b = eq(); a = truthy(a) === false || truthy(b) === false ? false : a === undefined || b === undefined ? undefined : b } return a }
  const eq = () => {
    let a = not()
    for (;;) {
      if (is('==')) a = both((x, y) => x === y || String(x) === String(y))(a, not())
      else if (is('!=')) a = both((x, y) => String(x) !== String(y))(a, not())
      else if (['<', '>', '<=', '>='].includes(t[i]?.op)) { i++; not(); a = undefined } else return a
    }
  }
  const not = () => { if (is('!')) { const v = truthy(not()); return v === undefined ? undefined : !v } return atom() }
  const atom = () => {
    const k = t[i++]
    if (!k) throw new Error('ended early')
    if (k.op === '(') { const v = or(); if (!is(')')) throw new Error('no closing bracket'); return v }
    if ('str' in k) return k.str
    if ('num' in k) return k.num
    if (!k.id) throw new Error('unexpected ' + k.op)
    if (is('(')) { const args = []; while (!is(')')) { args.push(or()); is(',') ; if (i > t.length) throw new Error('no closing bracket') } return CALL[k.id.toLowerCase()]?.(...args) }
    let v = k.id === 'true' ? true : k.id === 'false' ? false : k.id === 'null' ? null : known[k.id]
    while (is('[')) { or(); if (!is(']')) throw new Error('no closing bracket'); v = undefined }
    return v
  }
  try { const v = truthy(or()); return i < t.length ? undefined : v } catch { return undefined }
}
