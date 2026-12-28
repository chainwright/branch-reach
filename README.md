# branch-reach

You let a coding agent work on another machine, and to be careful you give it one thing: a credential that can push branches. Here is what the first branch reached in our test repository:

```
REACHED DEPLOY_TOKEN: 24 characters, sha256 ac8c99263332
REACHED identity token for repo:chainwright@299780707/branch-reach-lab@1514940919:pull_request
```

The agent changed one file, `build.mjs`. We opened the pull request, CI ran the build with the deploy secret in its environment, and the agent's code was in that build. The same commit from a fork:

```
EMPTY   DEPLOY_TOKEN
EMPTY   identity token
```

CI was set up when only people you trust could push. A leased worker can push too.

## See what yours reaches

```bash
npx github:chainwright/branch-reach#v0.2.0 path/to/repo
```

This assumes `main` is protected. If it isn't, the worker can push there too, and the list below is the least of it.

It reads the workflow files in that folder and prints each secret by name, the job that hands it over, and the checks that would lose a secret if the worker had a fork. Once installed it makes no requests, wants no token and runs none of your code: four short files and one dependency, `yaml`. Add `--branch agent/job-1` if the worker may push only that name, or `--json`. A workflow that lives in another repository is not read. It is listed with the secrets it is given.

```
chainwright/branch-reach-lab, 2 workflows. A worker that may only push a branch reaches:

  DEPLOY_TOKEN
      preview.yml › preview, on push to agent/job-1 and a pull request, from the step "npm run build"
```

On 58 public repositories of developer-tool companies, 43 of them from one company, it found a secret or an identity token within a branch's reach in 13, with no condition in the way. We read one finding from each of the 13 in the workflow file and all were right. In four more it depends on a condition that only a run can decide.

## Which credential you lease matters

| The worker holds | It reaches |
|---|---|
| a token without workflow permission | what this command tries to list |
| a write deploy key | any secret that no environment holds back. Ours added one line to a workflow and got the release secret |
| an account that owns only a fork | nothing, unless a workflow uses `pull_request_target` (see below) |

## Leasing a fork

GitHub gives a fork's pull request no secrets and a read-only token. It already treats [Dependabot](https://docs.github.com/en/code-security/dependabot/troubleshooting-dependabot/troubleshooting-dependabot-on-github-actions) as if it came from a fork, and [holds Copilot's workflows](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/configuring-agent-settings) until a person approves them. Your own agents get neither by default.

What we did: a second account with no rights in the repository, a fork under it, and a token for that account on the worker. It pushes to the fork and opens the pull request from there. Expect to approve its first run by hand, and to keep the fork in sync. If a workflow uses `pull_request_target` and fetches the pull request's code, a branch and a fork both reach its secrets, and the command says so.

On a new private repository GitHub has workflows for fork pull requests switched off, and sending them secrets is a separate switch, also off. We ran the branch half there with the same result as above, not the fork half.

The other way is to put the secret behind an environment that only `main` may use. Our worker's job was refused there: `Branch "agent/job-142" is not allowed to deploy to production`.

## What we ran

Every run is in [branch-reach-lab](https://github.com/chainwright/branch-reach-lab), with made-up secrets. One result surprised us: the secret does not have to be in the step that runs the agent's code. A build step without it swapped the program that the next step called, and that step had the secret. So the command counts every step after the first one that runs something from the repository.

It guesses that from the text. Marketplace actions are taken to run nothing of yours, apart from a short list such as `wrangler-action` and `changesets/action`, so an empty list is a good sign and not a guarantee. An identity token shows up only where the workflow asks for `id-token: write`, and it matters only if a cloud or registry trusts it.

MIT
