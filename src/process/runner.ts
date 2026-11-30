/** Default step executors: project command, and a Claude Code skill invocation. */
import { exec, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { StepContext, StepExecutor, StepResult } from './types.ts'

const run = promisify(exec)
const COMMAND_TIMEOUT_MS = 25 * 60_000
const CLAUDE_TIMEOUT_MS = 25 * 60_000

/** Runs `run: command:<project command>` through the shell and returns ok/failed. */
export class CommandRunner implements StepExecutor {
  constructor(private readonly root: string) {}
  async run(context: StepContext): Promise<StepResult> {
    if (context.step.run?.kind !== 'command') throw new Error('CommandRunner received a non-command step')
    try {
      const { stdout, stderr } = await run(context.step.run.value, { cwd: this.root, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 })
      return { outcome: 'ok', output: `${stdout}\n${stderr}`.slice(-4000) }
    } catch (error) {
      const output = (error as { stdout?: string; stderr?: string }).stdout || (error as { stderr?: string }).stderr || String(error)
      return { outcome: 'failed', output: String(output).slice(-4000) }
    }
  }
}

/** Runs `run: skill:<project skill>` by invoking Claude Code with the project instructions and skill path. */
export class ClaudeSkillRunner implements StepExecutor {
  constructor(private readonly root: string, private readonly model?: string) {}
  async run(context: StepContext): Promise<StepResult> {
    if (context.step.run?.kind !== 'skill') throw new Error('ClaudeSkillRunner received a non-skill step')
    const skill = context.step.run.value
    const expected = context.outcomes.length ? context.outcomes.join(', ') : 'done'
    const delivery = `push=${context.delivery.push} pr=${context.delivery.pr} merge=never`
    const prompt = [
      `You are executing one project-defined process step in ${context.project}.`,
      `Read the project root AGENTS.md, the referenced process definition, and the skill ${skill} before acting.`,
      `Run id: ${context.runId}`,
      `Step id: ${context.step.id}`,
      `Task input: ${context.input}`,
      `Prior evidence: ${JSON.stringify(context.evidence)}`,
      `Allowed write scopes: ${context.step.writes.join(', ') || 'none'}`,
      `Delivery: ${delivery}. Only the publish step may push or open a CR/PR; never merge.`,
      `Follow the project rules exactly. Return the step outcome as the last line: OUTCOME: <${expected}>.`,
      `If blocked, return OUTCOME: blocked. If the work failed, return OUTCOME: failed.`,
    ].join('\n')
    const publishes = /(^|[/-])publish([/-]|$)/.test(skill)
    const blocked = ['Bash(git merge:*)', 'Bash(gh pr merge:*)']
    if (!publishes || !context.delivery.push) blocked.push('Bash(git push:*)')
    if (!publishes || !context.delivery.pr) blocked.push('Bash(gh pr create:*)')
    const argv = [
      '-p', prompt,
      '--output-format', 'json',
      '--permission-mode', 'acceptEdits',
      ...(blocked.length ? ['--disallowedTools', blocked.join(',')] : []),
      ...(this.model ? ['--model', this.model] : []),
    ]
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile('claude', argv, { cwd: context.project, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }))
    })
    let parsed: { result?: unknown; message?: unknown; is_error?: unknown } = {}
    try { parsed = JSON.parse(stdout) as typeof parsed } catch { /* raw output */ }
    if (parsed.is_error === true) throw new Error(`skill ${skill} reported is_error`)
    const text = typeof parsed.result === 'string' ? parsed.result : typeof parsed.message === 'string' ? parsed.message : stdout
    const matches = [...text.matchAll(/OUTCOME:\s*([^\s]+)/gi)]
    if (!matches.length) throw new Error(`skill ${skill} did not return OUTCOME`)
    const outcome = matches.at(-1)![1]!.toLowerCase()
    if (outcome === 'failed') throw new Error(`skill ${skill} returned failed`)
    if (context.outcomes.length && !context.outcomes.includes(outcome)) throw new Error(`skill ${skill} returned unexpected outcome: ${outcome}`)
    return { outcome, output: `${text}\n${stderr}`.slice(-4000) }
  }
}

/** Runs command steps with the shell and skill steps with Claude Code. */
export class DefaultStepExecutor implements StepExecutor {
  private readonly command: CommandRunner
  private readonly skill: ClaudeSkillRunner
  constructor(root: string, model?: string) {
    this.command = new CommandRunner(root)
    this.skill = new ClaudeSkillRunner(root, model)
  }
  run(context: StepContext): Promise<StepResult> {
    return context.step.run?.kind === 'command' ? this.command.run(context) : this.skill.run(context)
  }
}
