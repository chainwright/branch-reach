#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { reach } from './reach.mjs'

const HELP = `branch-reach [folder] [--branch agent/job-1] [--main main] [--json]

Which secrets does a worker reach in CI when all it may do is push a branch?
Reads .github/workflows in the folder. No network, no tokens, nothing is run.

  --branch  the only branch name the worker may push (without it, any name except main)
  --main    the default branch (read from git when possible)
  --json    machine-readable output`

let args
try { args = parseArgs({ allowPositionals: true, options: { branch: { type: 'string' }, main: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } }) } catch (e) { console.error(e.message + '\n\n' + HELP); process.exit(2) }
if (args.values.help) { console.log(HELP); process.exit(0) }
const root = path.resolve(args.positionals[0] || '.'), dir = path.join(root, '.github/workflows')
if (!fs.existsSync(dir)) { console.error(`No .github/workflows in ${root}`); process.exit(2) }
const git = (...a) => { try { return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' } }
const repo = /[/:]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(git('remote', 'get-url', 'origin'))?.[1]
const main = args.values.main || git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '') || 'main'
const files = Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]))
if (!Object.keys(files).length) { console.error(`No workflow files in ${dir}`); process.exit(2) }
const r = reach(files, { repo, main, branch: args.values.branch })
if (args.values.json) { console.log(JSON.stringify({ repo, main, ...r }, null, 2)); process.exit(0) }

// One line per thing reached, then where.
const open = r.found.filter((f) => !f.environment), closed = r.found.filter((f) => f.environment)
const group = (rows) => {
  const m = new Map()
  for (const f of rows) for (const n of [...f.names, ...(f.identity ? ['identity token (id-token: write)'] : []), ...f.writes.map((w) => `GITHUB_TOKEN that can write ${w}`)]) m.set(n, [...(m.get(n) || []), f])
  return [...m].sort((a, b) => b[1].length - a[1].length)
}
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const print = (rows) => {
  for (const [name, at] of group(rows)) {
    console.log(`  ${name}`)
    const jobs = new Map(); for (const f of at) jobs.set(f.job, [...(jobs.get(f.job) || []), f])
    for (const [job, fs_] of [...jobs].slice(0, 3)) {
      const f = fs_[0]
      console.log(`      ${job}, on ${[...new Set(fs_.map((x) => (x.event === 'push' ? `push to ${x.branch}` : x.event === 'pull request' ? 'a pull request' : x.event)))].join(' and ')}, from the step "${cut(f.step, 60)}"${f.condition ? `\n        only if: ${cut(f.condition, 110)}` : ''}${f.environment ? `\n        behind the environment ${f.environment}` : ''}`)
    }
    if (jobs.size > 3) console.log(`      and ${jobs.size - 3} more jobs`)
  }
}
console.log(`\n${repo || path.basename(root)}, ${r.workflows} workflow${r.workflows === 1 ? '' : 's'}. A worker that may only push a branch reaches:\n`)
if (open.length) print(open); else console.log(r.elsewhere.length || r.unread.length ? '  nothing in the workflows read' : '  nothing')
if (closed.length) { console.log('\nBehind an environment. Safe if that environment allows only main or asks a person, open if it has no rule:\n'); print(closed) }
if (r.forkRisk.length) console.log(`\nThese run on pull_request_target and fetch the pull request's code, so a fork may reach their secrets too:\n  ${r.forkRisk.join('\n  ')}`)
if (r.elsewhere.length) console.log(`\nCalled from elsewhere, not read. If it runs code from the branch, that code gets what it is given:\n  ${r.elsewhere.join('\n  ')}`)
if (r.unread.length) console.log(`\nNot read: ${r.unread.join(', ')}`)
const dark = [...new Set(open.filter((f) => f.event === 'pull request' && f.names.length).map((f) => f.job))]
if (open.length) console.log(`\nGive the worker a fork instead and this list is empty${r.forkRisk.length ? ', except for the jobs above' : ''}.${dark.length ? ` ${dark.length === 1 ? 'One check would' : `${dark.length} checks would`} then run without a secret: ${dark.slice(0, 6).join(', ')}${dark.length > 6 ? ` and ${dark.length - 6} more` : ''}.` : ''}`)
console.log(`\nThat holds for a credential that cannot change workflow files. With a deploy key, or with workflow permission, the worker can ask for any secret that is not behind an environment${r.ifWorkflows.length ? `. Named in your workflows: ${r.ifWorkflows.join(', ')}` : ''}.\n`)
