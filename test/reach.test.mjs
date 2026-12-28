import test from 'node:test'
import assert from 'node:assert/strict'
import { reach } from '../reach.mjs'
import { evaluate } from '../when.mjs'
import { runsRepoCode, commands } from '../runs.mjs'

const wf = (on, job, top = '') => `on: ${on}\n${top}jobs:\n  build:\n    runs-on: ubuntu-latest\n${job.replace(/^/gm, '    ')}\n`
const STEPS = "steps:\n  - uses: actions/checkout@v4\n  - run: npm test\n    env: { KEY: '${{ secrets.KEY }}' }"
const names = (text, o) => [...new Set(reach(typeof text === 'string' ? { 'ci.yml': text } : text, o).found.flatMap((f) => f.names))]

test('a pull request build next to a secret', () => assert.deepEqual(names(wf('pull_request', STEPS)), ['KEY']))
test('push to any branch', () => assert.deepEqual(names(wf('push', STEPS)), ['KEY']))
test('push to main only is out of reach', () => assert.deepEqual(names(wf('{ push: { branches: [main] } }', STEPS)), []))
test('the default branch may have another name', () => {
  assert.deepEqual(names(wf('{ push: { branches: [trunk] } }', STEPS), { main: 'trunk' }), [])
  assert.deepEqual(names(wf('{ pull_request: { branches: [trunk] } }', STEPS), { main: 'trunk' }), ['KEY'])
})
test('the worker picks a name that fits release/**', () => {
  const r = reach({ 'r.yml': wf("{ push: { branches: ['release/**'] } }", STEPS) })
  assert.equal(r.found[0].branch, 'release/x')
  assert.deepEqual(names(wf("{ push: { branches: ['release/**'] } }", STEPS), { branch: 'agent/job-1' }), [])
})
test('branches-ignore and negated patterns', () => {
  assert.deepEqual(names(wf("{ push: { branches-ignore: ['agent/**'] } }", STEPS), { branch: 'agent/job-1' }), [])
  assert.deepEqual(names(wf("{ push: { branches: ['**', '!agent/**'] } }", STEPS), { branch: 'agent/job-1' }), [])
})
test('tags only, manual and scheduled runs are out of reach', () => {
  for (const on of ["{ push: { tags: ['v*'] } }", 'workflow_dispatch', "{ schedule: [{ cron: '0 0 * * *' }] }"]) assert.deepEqual(names(wf(on, STEPS)), [])
})
test('a pull request that waits for a label or a merge', () => {
  assert.deepEqual(names(wf('{ pull_request: { types: [labeled] } }', STEPS)), [])
  assert.deepEqual(names(wf('{ pull_request: { types: [opened, labeled] } }', "if: github.event.action == 'labeled'\n" + STEPS)), [])
  assert.deepEqual(names(wf('{ pull_request: { types: [opened, closed] } }', 'if: github.event.pull_request.merged == true\n' + STEPS)), [])
})
test('keeping forks out does not keep a branch out', () => assert.deepEqual(names(wf('pull_request', 'if: github.event.pull_request.head.repo.full_name == github.repository\n' + STEPS)), ['KEY']))
test('main-only condition', () => assert.deepEqual(names(wf('push', "if: github.ref == 'refs/heads/main'\n" + STEPS)), []))
test('an unknown condition is said out loud', () => {
  const r = reach({ 'ci.yml': wf('pull_request', "if: needs.changes.outputs.src == 'true'\n" + STEPS) })
  assert.match(r.found[0].condition, /needs\.changes/)
})
test('no checkout, or no code from the repository', () => {
  assert.deepEqual(names(wf('pull_request', "steps:\n  - run: curl -H \"$KEY\" https://example.com\n    env: { KEY: '${{ secrets.KEY }}' }")), [])
  assert.deepEqual(names(wf('pull_request', "steps:\n  - uses: actions/checkout@v4\n  - run: echo hi\n    env: { KEY: '${{ secrets.KEY }}' }")), [])
})
test('a secret used only before repository code runs is not counted, a later one is', () => {
  const s = "steps:\n  - uses: actions/checkout@v4\n  - uses: some/login@v1\n    with: { token: '${{ secrets.EARLY }}' }\n  - run: npm ci\n  - run: tar --version\n    env: { LATE: '${{ secrets.LATE }}' }"
  assert.deepEqual(names(wf('pull_request', s)), ['LATE'])
})
test('an action from the repository counts, in both spellings', () => {
  for (const at of ['./', '$/']) assert.deepEqual(names(wf('pull_request', `steps:\n  - uses: actions/checkout@v4\n  - uses: ${at}.github/actions/setup\n    with: { token: '\${{ secrets.KEY }}' }`)), ['KEY'])
})
test('a sign-in stays on the machine', () => {
  const s = (w) => `steps:\n  - uses: actions/checkout@v4\n${w}  - uses: docker/login-action@v3\n    with: { password: '\${{ secrets.HUB }}' }\n  - run: npm ci`
  assert.deepEqual(names(wf('pull_request', s(''))), ['HUB'])
  assert.deepEqual(names(wf('pull_request', "steps:\n  - uses: actions/checkout@v4\n    with: { token: '${{ secrets.PAT }}' }\n  - run: npm ci")), ['PAT'])
  assert.deepEqual(names(wf('pull_request', "steps:\n  - uses: actions/checkout@v4\n    with: { token: '${{ secrets.PAT }}', persist-credentials: false }\n  - run: npm ci")), [])
})
test('what editing workflows would add', () => {
  const r = reach({ 'ci.yml': wf('pull_request', STEPS), 'release.yml': wf('workflow_dispatch', STEPS.replaceAll('KEY', 'NPM')), 'prod.yml': wf('workflow_dispatch', 'environment: production\n' + STEPS.replaceAll('KEY', 'PROD')) })
  assert.deepEqual(r.ifWorkflows, ['NPM'])
})
test('job and workflow env, secrets[...] and toJSON(secrets)', () => {
  assert.deepEqual(names(wf('pull_request', "env: { A: '${{ secrets.JOB }}', B: \"${{ secrets['ODD-NAME'] }}\" }\nsteps:\n  - uses: actions/checkout@v4\n  - run: make", "env: { T: '${{ secrets.TOP }}' }\n")), ['TOP', 'JOB', 'ODD-NAME'])
  assert.deepEqual(names(wf('pull_request', "env: { A: '${{ toJSON(secrets) }}' }\nsteps:\n  - uses: actions/checkout@v4\n  - run: make")), ['every secret of the repository'])
})
test('a file called check-secrets.sh is not a secret', () => assert.deepEqual(names(wf('pull_request', 'steps:\n  - uses: actions/checkout@v4\n  - run: ./check-secrets.sh')), []))
test('identity token and write permissions', () => {
  const f = reach({ 'ci.yml': wf('pull_request', 'permissions: { id-token: write, packages: write }\nsteps:\n  - uses: actions/checkout@v4\n  - run: npm test') }).found[0]
  assert.equal(f.identity, true); assert.deepEqual(f.writes, ['packages'])
})
test('an environment is reported, not dropped', () => assert.equal(reach({ 'ci.yml': wf('pull_request', 'environment: production\n' + STEPS) }).found[0].environment, 'production'))
test('reusable workflows: named, inherited, both spellings', () => {
  const inner = "on: { workflow_call: {} }\njobs:\n  t:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n        env: { K: '${{ secrets.INNER }}' }\n"
  for (const at of ['./', '$/']) {
    assert.deepEqual(names({ 'a.yml': `on: pull_request\njobs:\n  c:\n    uses: ${at}.github/workflows/b.yml\n    secrets: { INNER: '\${{ secrets.OUTER }}' }\n`, 'b.yml': inner }), ['OUTER'])
    assert.deepEqual(names({ 'a.yml': `on: pull_request\njobs:\n  c:\n    uses: ${at}.github/workflows/b.yml\n    secrets: inherit\n`, 'b.yml': inner }), ['INNER'])
  }
  assert.deepEqual(names({ 'a.yml': 'on: pull_request\njobs:\n  c:\n    uses: ./.github/workflows/b.yml\n', 'b.yml': inner }), [])
})
test('pull_request_target that fetches the fork is called out', () => {
  assert.deepEqual(reach({ 'l.yml': "on: pull_request_target\njobs:\n  p:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@v4\n        with: { ref: '${{ github.event.pull_request.head.sha }}' }\n" }).forkRisk, ['l.yml › p'])
})
test('a broken file is reported', () => assert.deepEqual(reach({ 'x.yml': 'on: [push\njobs: {' }).unread, ['x.yml']))

test('conditions', () => {
  const k = { 'github.ref': 'refs/heads/agent/a', 'github.event_name': 'push' }
  const is = (e, v) => assert.equal(evaluate(e, k), v, e)
  is("${{ github.ref == 'refs/heads/main' }}", false); is("startsWith(github.ref, 'refs/heads/')", true); is('!cancelled() && needs.a.outputs.b', undefined)
  is("github.event_name == 'release' && needs.a.outputs.b", false); is("github.event_name == 'push' || needs.x", true); is("contains(fromJSON('[\"push\",\"x\"]'), github.event_name)", true); is("!(github.event_name == 'push')", false); is('needs.a[0] == 1 &&', undefined)
})
test('which commands read the repository', () => {
  const yes = ['npm ci', 'CI=1 pnpm test', 'if ! make lint; then exit 1; fi', 'echo "$(node scripts/v.mjs)"', 'set -e\n./build.sh', 'cd app && ../run.sh', 'sudo -E python3 setup.py', 'bash "scripts/x.sh"', 'docker build .', 'pip install -e .']
  const no = ['echo "npm test"', "echo 'x' # npm test", 'cat <<EOF\nnpm test\nEOF', 'curl -s https://x | jq .a', 'node -v', 'python3 - <<PY\nimport os\nPY', 'case "$X" in\n  npm) echo a;;\nesac', 'bash "$RUNNER_TEMP/a.sh"', 'docker login -u a', 'pip install twine', 'git diff --exit-code']
  for (const c of yes) assert.ok(runsRepoCode({ run: c }), c)
  for (const c of no) assert.equal(runsRepoCode({ run: c }), null, `${c} → ${JSON.stringify(commands(c))}`)
})

const HEAD = "steps:\n  - uses: actions/checkout@v4\n    with: { ref: '${{ github.event.pull_request.head.sha }}' }\n  - run: npm test\n    env: { KEY: '${{ secrets.KEY }}' }"
test('pull_request_target with the branch\'s code hands over its secrets, with main\'s code it does not', () => {
  assert.deepEqual(names(wf('pull_request_target', HEAD)), ['KEY'])
  assert.deepEqual(names(wf('pull_request_target', STEPS)), [])
})
test('a pull request to another base counts', () => {
  assert.deepEqual(names(wf('{ pull_request: { branches: [develop] } }', STEPS)), ['KEY'])
  assert.deepEqual(names(wf('{ pull_request: { branches: [develop] } }', "if: github.base_ref == 'main'\n" + STEPS)), [])
})
test('a step that runs only on main is not counted, a step that depends says so', () => {
  const step = (cond) => `steps:\n  - uses: actions/checkout@v4\n  - run: npm test\n  - run: npm publish\n    if: ${cond}\n    env: { TOKEN: '\${{ secrets.TOKEN }}' }`
  assert.deepEqual(names(wf('push', step("github.ref == 'refs/heads/main'"))), [])
  const r = reach({ 'ci.yml': wf('push', 'permissions: { contents: write }\n' + step("steps.x.outputs.go == 'yes'")) }).found
  assert.deepEqual(r.map((f) => [f.names, f.writes, Boolean(f.condition)]), [[[], ['contents'], false], [['TOKEN'], [], true]])
})
test('a job behind a skipped job is skipped, unless it says always()', () => {
  const two = (cond) => `on: push\njobs:\n  a:\n    if: github.ref == 'refs/heads/main'\n    runs-on: x\n    steps: [{ run: ls }]\n  b:\n    needs: a\n${cond}    runs-on: x\n    ${STEPS.replace(/\n/g, '\n    ')}\n`
  assert.deepEqual(names(two('')), [])
  assert.deepEqual(names(two('    if: always()\n')), ['KEY'])
})
test('a workflow in another repository is named, with what it is given', () => {
  const r = reach({ 'ci.yml': 'on: pull_request\njobs:\n  a: { uses: acme/shared/.github/workflows/b.yml@v1, secrets: inherit }\n  b:\n    uses: acme/shared/.github/workflows/c.yml@v1\n    secrets: { T: "${{ secrets.NPM }}" }\n' })
  assert.deepEqual(r.elsewhere, ['acme/shared/.github/workflows/b.yml@v1, called by ci.yml › a, gets every secret it asks for', 'acme/shared/.github/workflows/c.yml@v1, called by ci.yml › b, gets NPM'])
})
test('a GitHub App token minted before the branch\'s code', () => {
  const app = (use) => `steps:\n  - uses: actions/create-github-app-token@v2\n    id: app\n    with: { private-key: '\${{ secrets.APP }}' }\n  - uses: actions/checkout@v4\n  - run: npm test\n${use}`
  assert.deepEqual(names(wf('push', app("    env: { GH: '${{ steps.app.outputs.token }}' }"))), ['a GitHub App token'])
  assert.deepEqual(names(wf('push', app(''))), [])
})
test('a token pasted into a command is not printed', () => assert.doesNotMatch(reach({ 'ci.yml': wf('push', "permissions: write-all\nsteps:\n  - uses: actions/checkout@v4\n  - run: npm publish --token npm_A1b2C3d4E5f6G7h8I9j0K1l2M3n4") }).found[0].step, /A1b2/))
test('steps that are not a list make the file unread', () => assert.deepEqual(reach({ 'ci.yml': 'on: push\njobs: { a: { steps: hello } }' }).unread, ['ci.yml']))
