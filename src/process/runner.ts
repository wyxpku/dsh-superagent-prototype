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
    const prompt = [
      `You are executing one project-defined process step in ${this.root}.`,
      `Read the project root AGENTS.md and the referenced process definition and skill before acting.`,
      `Step id: ${context.step.id}`,
      `Skill: ${skill}`,
      `Allowed write scopes: ${context.step.writes.join(', ') || 'none'}`,
      `Do not merge, do not push, do not rewrite history.`,
      `Follow the project rules exactly. Return the step outcome as the last line: OUTCOME: <${expected}>.`,
      `Do not invent a different outcome; if blocked, return OUTCOME: blocked.`,
    ].join('\n')
    const argv = ['-p', prompt, '--output-format', 'json', ...(this.model ? ['--model', this.model] : [])]
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      execFile('claude', argv, { cwd: this.root, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }))
    }).catch((error: { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? '', stderr: error.stderr ?? String(error) }))
    const text = claudeText(stdout)
    const outcomes = [...text.matchAll(/OUTCOME:\s*([a-z0-9-]+)/gi)].map(match => match[1]!.toLowerCase())
    const outcome = outcomes.at(-1) ?? 'done'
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

/** Extracts the human result from Claude Code's JSON envelope, falling back to raw stdout. */
function claudeText(stdout: string): string {
  try {
    const parsed = JSON.parse(stdout) as { result?: unknown; message?: unknown }
    if (typeof parsed.result === 'string') return parsed.result
    if (typeof parsed.message === 'string') return parsed.message
  } catch { /* raw stdout */ }
  return stdout
}
