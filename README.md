# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.
## Process runtime

`pnpm build` produces `lib/process-cli.js`. The runtime is project-agnostic: it reads the target repository's root `AGENTS.md`, follows its local references, finds exactly one `superagent.process/v1` definition, and executes that contract. It never merges.

```bash
# Read-only: load instructions, validate the process, print the plan. No step runs.
node lib/process-cli.js dry-run --project /path/to/project

# Execute until a wait or a terminal state; state is stored outside the project.
node lib/process-cli.js run --project /path/to/project --input "the request"

# Resume a waiting run with one declared outcome.
node lib/process-cli.js resume --run <id> --outcome <outcome>

# Inspect a run.
node lib/process-cli.js status --run <id>

# Add --notify "<command>" to send each event as JSON on that command's stdin.
# Tag a run with --ticket <id> (or DSH_SUPERAGENT_TICKET); the running service
# watches the process state directory; wait/blocked wake the orchestrator, done is a panel notice.
# Add --events to run/resume/retry to print wait/done/blocked JSON lines on stderr.
```

The worker tool `orchestrator_process` exposes `dry-run`, `validate` and `status` only, constrained to the ticket execution directory; execution stays in the CLI.

`command:` steps run the project command; `skill:` steps invoke Claude Code with the project instructions, the task input and the skill path. A skill reports its result on the last line as `OUTCOME: <token>`; a missing outcome, `is_error`, a non-zero exit or a timeout fails the run closed. `writes` is checked from the base HEAD and `git status`; a read-only step that changes files is blocked and only the violating paths are restored to the base; allowed output and human edits stay. State defaults to `$XDG_STATE_HOME/dsh-superagent/process` (or `~/.cache/dsh-superagent/process`).

`needs` is validated, `produces` is checked after a successful transition, and `wait`/`done`/`blocked` events are emitted. An `agent_team` step with `roles` runs one Claude Code subagent per role in parallel; role-level `writes` is rejected because only the step-level write scope is enforced. `isolation: fresh` runs the step in a detached git worktree and copies only declared `writes` back. A crash leaves the run `running`; use `retry --force` explicitly.


## License

[MIT](LICENSE)
