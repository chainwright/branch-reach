# branch-reach

You let a coding agent work on another machine, and to be careful you give it one thing: the right to push a branch. Here is what that branch reached in our test repository:

```
REACHED DEPLOY_TOKEN: 24 characters, sha256 ac8c99263332
REACHED identity token for repo:chainwright@299780707/branch-reach-lab@1514940919:pull_request
```

The agent changed one file, `build.mjs`. CI ran it, as it runs every branch, with the deploy secret in the environment. The same commit sent from a fork:

```
EMPTY   DEPLOY_TOKEN
EMPTY   identity token
```

CI was set up when only people you trust could push. A leased worker can push too.

## See what yours reaches

```bash
npx github:chainwright/branch-reach path/to/repo
```

It reads the workflow files in that folder and prints the secrets by name, the job that hands each one over, and the checks that would go without a secret if the worker had a fork. It needs no token, makes no requests and runs none of your code. `--branch agent/job-1` if the worker may push only that name, `--json` for a script.

```
chainwright/branch-reach-lab, 2 workflows. A worker that may only push a branch reaches:

  DEPLOY_TOKEN
      preview.yml › preview, on push to agent/job-1 and a pull request, from the step "npm run build"
```

## What to do about it

**Lease a fork, not a branch.** GitHub gives a fork's pull request no secrets and a read-only token. It already treats [Dependabot](https://docs.github.com/en/code-security/dependabot/troubleshooting-dependabot/troubleshooting-dependabot-on-github-actions) as if it came from a fork, and it [holds Copilot's workflows](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/configuring-agent-settings) until a person approves them. Your own agents get neither unless you set it up. The price is a click to approve the first run from a new account. It stops working if a workflow uses `pull_request_target` and fetches the pull request's code, so the command points those out.

**Or put the secret behind an environment** that only `main` may use. Our worker's job was refused there: `Branch "agent/job-142" is not allowed to deploy to production`.

## What we ran

All in [branch-reach-lab](https://github.com/chainwright/branch-reach-lab), with made-up secrets.

| The worker | Deploy secret | Identity token | Secret behind an environment |
|---|---|---|---|
| pushes a branch | reached | reached | refused |
| opens a pull request from that branch | reached | reached | refused |
| opens it from a fork, same commit | empty | empty | refused |

Two more things we checked:

- The secret does not have to be in the step that runs the agent's code. A build step without it swapped the program that the next step called, and that step had the secret.
- A deploy key with write access may edit workflow files. Ours asked for the release secret, which no branch build used, and got it. A personal access token without the `workflow` scope was refused.

## What it can miss

It guesses from the text whether a step runs something from the repository. Marketplace actions are taken to run nothing of yours, apart from a short list such as `wrangler-action` and `changesets/action`. Conditions it cannot decide are printed under "only if". It cannot see branch rules or environment rules, so it tells you where to look. We tested on a public repository; private ones have their own setting for forks.

MIT
