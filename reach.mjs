// Which secrets can a worker reach in CI when all it may do is push a branch?
// Reads workflow files only. No network, no tokens, nothing is run.
import { parse } from 'yaml'
import { evaluate } from './when.mjs'
import { runsRepoCode } from './runs.mjs'

const SECRET = /secrets\s*(?:\.\s*([A-Za-z_][\w-]*)|\[\s*'([^']+)'\s*\])/g
const ALL_SECRETS = /toJSON\(\s*secrets\s*\)|secrets\s*\[(?!\s*')/
// These sign the machine in, and the sign-in is still there when later steps run.
const SIGNS_IN = /^(?:docker\/login-action|aws-actions\/(?:configure-aws-credentials|amazon-ecr-login)|google-github-actions\/auth|azure\/login|webfactory\/ssh-agent|hashicorp\/vault-action|1password\/load-secrets-action|actions\/checkout)@/i
// These mint a GitHub token that later steps use through steps.<id>.outputs.
const APP_TOKEN = /^(?:actions\/create-github-app-token|tibdex\/github-app-token)@/i
// A condition with one of these runs the job even when a job it needs was skipped.
const ANYWAY = /\b(?:always|failure|cancelled)\s*\(/i

const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]).map(String)
export const secretsIn = (v) => {
  const t = ((typeof v === 'string' ? v : JSON.stringify(v ?? '')).match(/\$\{\{[\s\S]*?\}\}/g) || []).join(' ')
  const names = [...t.matchAll(SECRET)].map((m) => m[1] || m[2]).filter((n) => !/^github_token$/i.test(n))
  if (ALL_SECRETS.test(t)) names.push('every secret of the repository')
  return names
}

function glob(p) {
  let r = ''
  for (let i = 0; i < p.length; i++) {
    if (p.startsWith('**', i)) { r += '.*'; i++ } else if (p[i] === '*') r += '[^/]*'
    else if ('?+[]'.includes(p[i])) r += p[i]
    else r += p[i].replace(/[\\^$.|(){}]/g, '\\$&')
  }
  try { return new RegExp(`^${r}$`) } catch { return /^$/ }
}
const allows = (patterns, name) => patterns.reduce((ok, p) => (p.startsWith('!') ? ok && !glob(p.slice(1)).test(name) : ok || glob(p).test(name)), false)
const sample = (p) => p.replace(/\*\*?/g, 'x').replace(/\[[^\]]*\][+?*]?/g, '1').replace(/[?+]/g, '')

// A branch name the worker could push that starts this workflow, or null.
function pushBranch(on, { branch, main }) {
  if (!('push' in on)) return null
  const p = on.push || {}
  if (p.tags && !p.branches && !p['branches-ignore']) return null
  const ok = (name) => name !== main && (p['branches-ignore'] ? !list(p['branches-ignore']).some((x) => glob(x).test(name)) : !p.branches || allows(list(p.branches), name))
  if (ok(branch.name)) return branch.name
  if (branch.fixed || !p.branches) return null
  // The worker names its own branches, so a filter like release/** does not stop it.
  return list(p.branches).filter((x) => !x.startsWith('!') && !/^(main|master)$/.test(x)).map(sample).find(ok) ?? null
}

const triggers = (wf) => {
  const on = wf.on ?? wf[true] ?? wf.true
  return typeof on === 'string' ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((k) => [k, null])) : on || {}
}

const contexts = (event, name, o) => {
  const pr = event !== 'push', target = event === 'pull_request_target'
  const g = {
    event_name: target ? event : pr ? 'pull_request' : 'push', repository: o.repo, repository_owner: o.repo.split('/')[0],
    ref: target ? `refs/heads/${o.main}` : pr ? 'refs/pull/1/merge' : `refs/heads/${name}`, ref_name: target ? o.main : pr ? '1/merge' : name, ref_type: 'branch', head_ref: pr ? name : '', base_ref: pr ? o.base || o.main : '',
    'event.repository.fork': false, 'event.repository.full_name': o.repo, 'event.repository.default_branch': o.main,
  }
  if (pr) Object.assign(g, { 'event.pull_request.head.repo.full_name': o.repo, 'event.pull_request.head.repo.fork': false, 'event.pull_request.head.ref': name, 'event.pull_request.base.ref': o.base || o.main, 'event.pull_request.merged': false, 'event.pull_request.base.repo.full_name': o.repo })
  return Object.fromEntries(Object.entries(g).map(([k, v]) => [`github.${k}`, v]))
}

// A push to an open pull request arrives as another action than the first one, so try both.
const decide = (expr, event, name, o) => {
  const seen = (event === 'push' ? [undefined] : ['opened', 'synchronize']).map((action) => evaluate(expr, { ...contexts(event, name, o), 'github.event.action': action }))
  return seen.includes(true) ? true : seen.includes(undefined) ? undefined : false
}

function writes(perm) {
  if (perm === 'write-all') return ['write-all']
  return perm && typeof perm === 'object' ? Object.entries(perm).filter(([, v]) => v === 'write').map(([k]) => k) : []
}

// Long random-looking words in a command are not repeated in the output: someone may have pasted a token there.
const shown = (t) => t.replace(/\bQ\b/g, '…').replace(/[A-Za-z0-9_-]{24,}/g, (w) => (/\d/.test(w) && /[A-Za-z]/.test(w) ? '…' : w)).replace(/\s+/g, ' ')

// Every way one job can hand something to code from the branch. `keep` says which steps to count.
function readJob(job, wf, given, event, keep) {
  const steps = job.steps.filter((s) => s && typeof s === 'object' && keep(s))
  // On pull_request_target a plain checkout fetches main; only one that names the pull request fetches the worker's code.
  const checkout = steps.findIndex((s) => /^actions\/checkout@/.test(s.uses || '') && (event === 'pull_request_target' ? takesHead(s) : !(s.with?.repository && !/github\.repository|head\.repo/.test(s.with.repository))))
  const first = checkout < 0 ? -1 : steps.findIndex((s, i) => i > checkout && runsRepoCode(s))
  if (first < 0) return null
  // From the first step that runs repository code, that code can change what the later steps run.
  const at = [wf.env, job.env, job.container, job.services, ...steps.slice(0, first).filter((s) => SIGNS_IN.test(s.uses || '') && s.with?.['persist-credentials'] !== false), ...steps.slice(first)]
  let names = [...new Set(at.flatMap(secretsIn))]
  if (given) names = names.flatMap((n) => given[n] ?? [])
  const later = JSON.stringify([job.env ?? null, ...steps.slice(first)])
  if (steps.slice(0, first).some((s) => APP_TOKEN.test(s.uses || '') && s.id && later.includes(`steps.${s.id}.outputs.`))) names.push('a GitHub App token')
  const perm = writes(job.permissions ?? wf.permissions)
  return { names: [...new Set(names)], identity: perm.includes('id-token') || perm.includes('write-all'), writes: perm.filter((p) => p !== 'id-token'), step: shown(runsRepoCode(steps[first])) }
}
const takesHead = (s) => /head/.test(JSON.stringify(s.with || {}))

/** files: { 'ci.yml': text }, options: { repo, main, branch } */
export function reach(files, options = {}) {
  const o = { repo: options.repo || 'owner/repo', main: options.main || 'main', branch: { name: options.branch || 'agent/job-1', fixed: Boolean(options.branch) } }
  const wfs = {}, unread = []
  for (const [f, text] of Object.entries(files)) {
    try { const w = parse(text, { merge: true, logLevel: 'error' }); if (w?.jobs && Object.values(w.jobs).every((j) => !j?.steps || Array.isArray(j.steps))) wfs[f] = w; else unread.push(f) } catch { unread.push(f) }
  }
  const found = [], elsewhere = []
  // A job is skipped when a job it needs was skipped, unless its condition says to run anyway.
  const runs = (wf, id, event, name, at, seen = []) => {
    const job = wf.jobs[id], own = decide(job?.if, event, name, at)
    if (own === false || seen.includes(id) || ANYWAY.test(String(job?.if ?? ''))) return own
    const before = list(job?.needs).filter((n) => wf.jobs[n]).map((n) => runs(wf, n, event, name, at, [...seen, id]))
    return before.includes(false) ? false : before.includes(undefined) ? undefined : own
  }
  const visit = (file, wf, event, name, path, given, outer, base) => {
    const at = { ...o, base }
    for (const [id, job] of Object.entries(wf.jobs)) {
      if (!job || typeof job !== 'object') continue
      const when = runs(wf, id, event, name, at)
      if (when === false) continue
      const sure = when === true && outer !== 'maybe'
      const label = [...path, `${file} › ${id}`]
      if (job.uses) {
        const local = /^[.$]\/\.github\/workflows\/(.+)$/.exec(String(job.uses))?.[1]
        const pass = job.secrets === 'inherit' ? given : Object.fromEntries(Object.entries(job.secrets || {}).map(([k, v]) => [k, secretsIn(v).flatMap((n) => (given ? given[n] ?? [] : [n]))]))
        if (local && wfs[local] && path.length < 4) visit(local, { ...wfs[local], permissions: wfs[local].permissions ?? job.permissions ?? wf.permissions }, event, name, label, pass, sure ? 'yes' : 'maybe', base)
        else {
          const gets = job.secrets === 'inherit' ? ['every secret it asks for'] : [...new Set(Object.values(pass || {}).flat())]
          const perm = writes(job.permissions ?? wf.permissions)
          if (perm.includes('id-token') || perm.includes('write-all')) gets.push('an identity token')
          const line = `${job.uses}, called by ${label.join(' → ')}, gets ${gets.join(', ')}`
          if (gets.length && event !== 'pull_request_target' && !elsewhere.includes(line)) elsewhere.push(line)
        }
        continue
      }
      if (!job.steps) continue
      // Steps that surely run first, then those whose condition only the run can decide.
      const state = new Map(job.steps.map((s) => [s, decide(s?.if, event, name, at)]))
      const all = readJob(job, wf, given, event, (s) => state.get(s) !== false)
      if (!all) continue
      const certain = readJob(job, wf, given, event, (s) => state.get(s) === true)
      const env = typeof job.environment === 'object' ? job.environment?.name : job.environment
      const add = (r, condition) => { if (r.names.length || r.identity || r.writes.length) found.push({ job: label.join(' → '), event, branch: name, ...r, environment: env ? String(env) : null, condition: condition && condition.replace(/\s+/g, ' ') }) }
      const why = sure ? null : String(job.if ?? 'a job before it has a condition')
      if (certain) add(certain, why)
      const rest = { ...all, names: all.names.filter((n) => !certain?.names.includes(n)), ...(certain && { identity: false, writes: [] }) }
      add(rest, why ?? String(job.steps.find((s) => state.get(s) === undefined && (!certain || secretsIn(s).length))?.if ?? 'a step has a condition'))
    }
  }
  for (const [file, wf] of Object.entries(wfs)) {
    const on = triggers(wf)
    const b = pushBranch(on, o)
    if (b) visit(file, wf, 'push', b, [], null)
    for (const [key, event] of [['pull_request', 'pull request'], ['pull_request_target', 'pull_request_target']]) {
      const base = key in on ? prBase(on[key], o) : null
      if (base) visit(file, wf, event, o.branch.name, [], null, undefined, base)
    }
  }
  // Someone who can edit workflow files can ask for any secret by name, so list the names in use that no environment holds back.
  const reached = new Set(found.filter((f) => !f.environment).flatMap((f) => f.names))
  const named = Object.values(wfs).flatMap((w) => [...secretsIn([w.env ?? null]), ...Object.values(w.jobs).filter((j) => j && !j.environment).flatMap((j) => secretsIn([j.env ?? null, j.steps ?? null, j.secrets ?? null, j.with ?? null, j.container ?? null]))])
  const ifWorkflows = [...new Set(named)].filter((n) => !reached.has(n)).sort()
  return { found, ifWorkflows, workflows: Object.keys(wfs).length, unread, elsewhere, forkRisk: forkRisk(wfs) }
}

// The base a pull request from the worker's branch could name, without a person labelling or closing it first. Null if none starts this workflow.
const prBase = (p, o) => {
  if (!p) return o.main
  if (p.types && !list(p.types).some((x) => /^(opened|synchronize|reopened|ready_for_review)$/.test(x))) return null
  const ok = (name) => (p['branches-ignore'] ? !list(p['branches-ignore']).some((x) => glob(x).test(name)) : !p.branches || allows(list(p.branches), name))
  if (ok(o.main)) return o.main
  return list(p.branches).filter((x) => !x.startsWith('!')).map(sample).find(ok) ?? null
}

// pull_request_target hands secrets to forks as well, if the job then fetches the fork's code.
function forkRisk(wfs) {
  return Object.entries(wfs).filter(([, w]) => 'pull_request_target' in triggers(w)).flatMap(([f, w]) => Object.entries(w.jobs).filter(([, j]) => (j?.steps || []).some((s) => /^actions\/checkout@/.test(s?.uses || '') && takesHead(s))).map(([id]) => `${f} › ${id}`))
}
