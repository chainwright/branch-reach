// Does a step run something the worker wrote? A guess from the text, on the careful side in both directions.

// Tools that read scripts, builds or config from the folder they run in. A path to a script counts as well.
const TOOL = /^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|node|deno|tsx|ts-node|nx|turbo|vite|vitest|jest|playwright|cypress|eslint|prettier|biome|tsc|next|astro|wrangler|vercel|netlify|changeset|semantic-release|lerna|python3?|pip3?|uv|uvx|poetry|pdm|hatch|tox|nox|pytest|ruff|mypy|pre-commit|flake8|make|just|task|mise|cargo|go|gofmt|golangci-lint|goreleaser|bundle|rake|ruby|gem|rspec|composer|php|phpunit|mix|dotnet|gradle|mvn|java|swift|swiftlint|fastlane|pod|xcodebuild|xcrun|flutter|dart|docker|docker-compose|helm|terraform|tofu|pulumi|serverless|sst|bazel|bazelisk|cmake|ninja|bash|sh|zsh|source|\.|act|vale|shellcheck)$/
const INLINE = /^(?:node|bun|deno|python3?|ruby|perl)\s+(?:-(?:e|c|p|pe|m json\.tool)\b|-\s|--eval\b|-$|--input-type=module\s+-e\b)|^(?:node|npm|pnpm|yarn|bun|python3?|pip|go|cargo|deno|uv|ruby|java|docker)\s+(?:-v|--version|version)\s*$|^docker\s+(?:login|logout|pull|tag|push|images|inspect|info|manifest|buildx\s+(?:create|use|ls|imagetools))\b|^pip3?\s+install\s+(?!.*(?:-r|-e|\s\.))/
// Actions that run a script, a build or a config file from the repository.
const RUNNER = /^(?:cloudflare\/wrangler-action|changesets\/action|cypress-io\/github-action|nick-fields\/retry|nick-invision\/retry|goreleaser\/goreleaser-action|pypa\/cibuildwheel|chromaui\/action|gradle\/gradle-build-action|JS-DevTools\/npm-publish|semantic-release\/[\w-]+|cycjimmy\/semantic-release-action|expo\/expo-github-action\/[\w-]+|borales\/actions-yarn|bahmutov\/npm-install|pre-commit\/action|amondnet\/vercel-action|FirebaseExtended\/action-hosting-deploy|coactions\/setup-xvfb|GabrielBB\/xvfb-action)@/i

// Splits a shell script into simple commands, including those inside $(…). Quoted text that is not a plain word becomes Q.
export function commands(script) {
  const s = String(script ?? '').replace(/\$\{\{[\s\S]*?\}\}/g, 'X').replace(/\\\r?\n/g, ' ')
  const out = [], docs = []
  let i = 0
  const quoted = (text) => (/^[\w./$@{}:=+-]+$/.test(text) ? text : 'Q')
  const double = () => { let v = ''; i++; while (i < s.length && s[i] !== '"') { if (s[i] === '\\') { v += s[i + 1] ?? ''; i += 2 } else if (s[i] === '$' && s[i + 1] === '(') { v += sub() } else if (s[i] === '`') { v += tick() } else v += s[i++] } i++; return quoted(v) }
  const tick = () => { const e = s.indexOf('`', i + 1); const inner = s.slice(i + 1, e < 0 ? s.length : e); i = e < 0 ? s.length : e + 1; out.push(...commands(inner)); return ' ?'.trim() }
  const sub = () => {
    if (s[i + 2] === '(') { const e = s.indexOf('))', i); i = e < 0 ? s.length : e + 2; return '1' }
    i += 2; run(')'); return '?'
  }
  const run = (end) => {
    let c = '', depth = 0
    const flush = () => { if (c.trim()) out.push(c.trim()); c = '' }
    while (i < s.length) {
      const ch = s[i]
      if (ch === '\\') { c += s[i + 1] ?? ''; i += 2 } else if (ch === "'") { const e = s.indexOf("'", i + 1); c += quoted(s.slice(i + 1, e < 0 ? s.length : e)); i = e < 0 ? s.length : e + 1 } else if (ch === '"') c += double()
      else if (ch === '`') c += tick()
      else if (ch === '$' && s[i + 1] === '(') c += sub()
      else if (ch === '$' && s[i + 1] === '{') { const e = s.indexOf('}', i); c += s.slice(i, e + 1).replace(/[^\w${}]/g, '_'); i = e < 0 ? s.length : e + 1 } else if (ch === '#' && (!c || /\s$/.test(c))) { while (i < s.length && s[i] !== '\n') i++ } else if (ch === '<' && s[i + 1] === '<' && s[i + 2] !== '<') { const m = /^<<[-~]?\s*(['"]?)([\w-]+)\1/.exec(s.slice(i)); if (m) { docs.push(m[2]); i += m[0].length } else i += 2 } else if ((ch === '<' || ch === '>') && s[i + 1] === '(') { i += 2; run(')') } else if (ch === '>' || ch === '<') { i++; while (s[i] === '>' || s[i] === '<' || s[i] === '&' || s[i] === ' ') i++; while (i < s.length && /[^\s;|&()]/.test(s[i])) { if (s[i] === '"') double(); else if (s[i] === '$' && s[i + 1] === '(') sub(); else i++ } } else if (ch === '\n') {
        i++; flush()
        while (docs.length) { const d = docs.shift(); while (i < s.length) { const e = s.indexOf('\n', i), l = s.slice(i, e < 0 ? s.length : e); i = e < 0 ? s.length : e + 1; if (l.trim() === d) break } }
      } else if (ch === ';' || ch === '|' || ch === '&') { i++; flush() } else if (ch === '(') { depth++; i++; if (/^\s*[\w-]+$/.test(c)) c += '('; else if (!/=$/.test(c)) flush() } else if (ch === ')') { i++; if (!depth) { if (end) { flush(); return } c = ''; continue } depth--; if (/\($/.test(c)) c += ')'; else flush() } else c += s[i++]
    }
    flush()
  }
  run()
  const own = new Set(out.map((c) => /^(?:function\s+)?([\w-]+)\s*\(\)/.exec(c)?.[1]).filter(Boolean))
  return out.map((l) => {
    let c = l.replace(/^(?:function\s+)?[\w-]+\s*\(\)\s*/, ''), was
    do { was = c; c = c.replace(/^(?:if|elif|while|until|then|else|do|time|sudo(?:\s+-\w+)*|command(?!\s+-)|!|\{|nohup|exec|timeout(?:\s+-\S+)*\s+\S+|xvfb-run(?:\s+-\S+)*)(?:\s+|$)/, '').replace(/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=\S*(?:\s+|$)/, '') } while (c !== was)
    return c.trim()
  }).filter((c) => /^[\w./~$@{]/.test(c) && !own.has(c.split(/\s/)[0]) && !/^(?:Q|\?|\d)/.test(c))
}

// Files outside the checkout: the workflow put them there.
const OUTSIDE = /^(?:(?:bash|sh|zsh|node|python3?|source|\.)\s+)?(?:\$\{?(?:RUNNER_TEMP|HOME|GITHUB_ACTION_PATH)\}?|\/tmp|\/usr|\/opt|\/home|\/etc|~)\//

export function runsRepoCode(step) {
  if (step.uses) return /^[.$]\//.test(step.uses) ? step.uses : RUNNER.test(step.uses) || /^pnpm\/action-setup@/.test(step.uses) && step.with?.run_install && step.with.run_install !== 'false' ? step.uses : null
  return commands(step.run).find((c) => (TOOL.test(c.split(/\s/)[0]) || /^(?:\.{1,2}\/|\$\{?GITHUB_WORKSPACE\}?\/|[\w@.-]+\/)[^=]*$/.test(c.split(/\s/)[0])) && !INLINE.test(c) && !OUTSIDE.test(c)) ?? null
}
