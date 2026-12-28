// Which secrets can a worker reach in CI when all it may do is push a branch?
// Reads workflow files only. No network, no tokens, nothing is run.
import { parse } from 'yaml'
import { evaluate } from './when.mjs'
import { runsRepoCode } from './runs.mjs'

const SECRET = /secrets\s*(?:\.\s*([A-Za-z_][\w-]*)|\[\s*'([^']+)'\s*\])/g
const ALL_SECRETS = /toJSON\(\s*secrets\s*\)|secrets\s*\[(?!\s*')/
// These sign the machine in, and the sign-in is still there when later steps run.
const SIGNS_IN = /^(?:docker\/login-action|aws-actions\/(?:configure-aws-credentials|amazon-ecr-login)|google-github-actions\/auth|azure\/login|webfactory\/ssh-agent|hashicorp\/vault-action|1password\/load-secrets-action|actions\/checkout)@/i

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
  const pr = event !== 'push'
  const g = {
    event_name: pr ? 'pull_request' : 'push', repository: o.repo, repository_owner: o.repo.split('/')[0],
    ref: pr ? 'refs/pull/1/merge' : `refs/heads/${name}`, ref_name: pr ? '1/merge' : name, ref_type: 'branch', head_ref: pr ? name : '', base_ref: pr ? o.main : '',
    'event.repository.fork': false, 'event.repository.full_name': o.repo, 'event.repository.default_branch': o.main,
  }
  if (pr) Object.assign(g, { 'event.pull_request.head.repo.full_name': o.repo, 'event.pull_request.head.repo.fork': false, 'event.pull_request.head.ref': name, 'event.pull_request.base.ref': o.main, 'event.pull_request.merged': false, 'event.pull_request.base.repo.full_name': o.repo })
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

// Every way one job can hand something to code from the branch.
function readJob(job, wf, given) {
  const steps = (job.steps || []).filter((s) => s && typeof s === 'object')
  const checkout = steps.findIndex((s) => /^actions\/checkout@/.test(s.uses || '') && !(s.with?.repository && !/github\.repository|head\.repo/.test(s.with.repository)))
  const first = checkout < 0 ? -1 : steps.findIndex((s, i) => i > checkout && runsRepoCode(s))
  if (first < 0) return null
  // From the first step that runs repository code, that code can change what the later steps run.
  const at = [wf.env, job.env, job.container, job.services, ...steps.slice(0, first).filter((s) => SIGNS_IN.test(s.uses || '') && s.with?.['persist-credentials'] !== false), ...steps.slice(first)]
  let names = [...new Set(at.flatMap(secretsIn))]
  if (given) names = names.flatMap((n) => given[n] ?? [])
  const perm = writes(job.permissions ?? wf.permissions)
  return { names: [...new Set(names)], identity: perm.includes('id-token') || perm.includes('write-all'), writes: perm.filter((p) => p !== 'id-token'), step: runsRepoCode(steps[first]).replace(/\bQ\b/g, '…').replace(/\s+/g, ' ') }
}

/** files: { 'ci.yml': text }, options: { repo, main, branch } */
export function reach(files, options = {}) {
  const o = { repo: options.repo || 'owner/repo', main: options.main || 'main', branch: { name: options.branch || 'agent/job-1', fixed: Boolean(options.branch) } }
  const wfs = {}, unread = []
  for (const [f, text] of Object.entries(files)) {
    try { const w = parse(text, { merge: true, logLevel: 'error' }); if (w?.jobs) wfs[f] = w; else unread.push(f) } catch { unread.push(f) }
  }
  const found = []
  const visit = (file, wf, event, name, path, given, outer) => {
    for (const [id, job] of Object.entries(wf.jobs)) {
      if (!job || typeof job !== 'object') continue
      const when = decide(job.if, event, name, o)
      if (when === false) continue
      const sure = when === true && outer !== 'maybe'
      const label = [...path, `${file} › ${id}`]
      if (job.uses) {
        const local = /^[.$]\/\.github\/workflows\/(.+)$/.exec(String(job.uses))?.[1]
        const pass = job.secrets === 'inherit' ? given : Object.fromEntries(Object.entries(job.secrets || {}).map(([k, v]) => [k, secretsIn(v).flatMap((n) => (given ? given[n] ?? [] : [n]))]))
        if (local && wfs[local] && path.length < 4) visit(local, { ...wfs[local], permissions: wfs[local].permissions ?? job.permissions ?? wf.permissions }, event, name, label, pass, sure ? 'yes' : 'maybe')
        continue
      }
      const r = readJob(job, wf, given)
      if (!r || (!r.names.length && !r.identity && !r.writes.length)) continue
      const env = typeof job.environment === 'object' ? job.environment?.name : job.environment
      found.push({ job: label.join(' → '), event, branch: name, ...r, environment: env ? String(env) : null, condition: sure ? null : String(job.if ?? 'the calling job has a condition').replace(/\s+/g, ' ') })
    }
  }
  for (const [file, wf] of Object.entries(wfs)) {
    const on = triggers(wf)
    const b = pushBranch(on, o)
    if (b) visit(file, wf, 'push', b, [], null)
    if ('pull_request' in on && prToMain(on.pull_request, o)) visit(file, wf, 'pull request', o.branch.name, [], null)
  }
  // Someone who can edit workflow files can ask for any secret by name, so list the names in use that no environment holds back.
  const reached = new Set(found.filter((f) => !f.environment).flatMap((f) => f.names))
  const named = Object.values(wfs).flatMap((w) => [...secretsIn([w.env ?? null]), ...Object.values(w.jobs).filter((j) => j && !j.environment).flatMap((j) => secretsIn([j.env ?? null, j.steps ?? null, j.secrets ?? null, j.with ?? null, j.container ?? null]))])
  const ifWorkflows = [...new Set(named)].filter((n) => !reached.has(n)).sort()
  return { found, ifWorkflows, workflows: Object.keys(wfs).length, unread, forkRisk: forkRisk(wfs) }
}

// A pull request the worker's branch opens against main, without a person labelling or closing it first.
const prToMain = (p, o) => {
  if (!p) return true
  if (p.types && !list(p.types).some((x) => /^(opened|synchronize|reopened|ready_for_review)$/.test(x))) return false
  return p['branches-ignore'] ? !list(p['branches-ignore']).some((x) => glob(x).test(o.main)) : !p.branches || allows(list(p.branches), o.main)
}

// pull_request_target hands secrets to forks as well, if the job then fetches the fork's code.
function forkRisk(wfs) {
  return Object.entries(wfs).filter(([, w]) => 'pull_request_target' in triggers(w)).flatMap(([f, w]) => Object.entries(w.jobs).filter(([, j]) => (j?.steps || []).some((s) => /^actions\/checkout@/.test(s?.uses || '') && /head/.test(JSON.stringify(s.with || {})))).map(([id]) => `${f} › ${id}`))
}
