#!/usr/bin/env node
/** CLI for the project-agnostic runtime: dry-run, run, resume, status. Merge is never allowed; push/PR only through a publish-authorized skill. */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadProjectInstructions, InstructionsError } from './loader.ts'
import { buildPlan, formatPlan } from './plan.ts'
import { ProcessRuntime } from './runtime.ts'
import type { ProcessEvent } from './types.ts'
import { CommandNotifier } from './notify.ts'
import { DefaultStepExecutor } from './runner.ts'
import { GitWorkspaceGuard } from './guard.ts'
import { defaultStateDir, readRun } from './state.ts'

function value(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  const next = args[index + 1]
  if (!next || next.startsWith('--')) throw new Error(`${name} requires a value`)
  return next
}

function printState(state: Awaited<ReturnType<ProcessRuntime['start']>>['state'], json: boolean): void {
  if (json) { console.log(JSON.stringify(state, null, 2)); return }
  console.log(`run: ${state.id}`)
  console.log(`status: ${state.status}`)
  console.log(`current: ${state.current}`)
  if (state.message) console.log(`message: ${state.message}`)
  if (state.pending) {
    console.log(`waiting: ${state.pending.step}`)
    console.log(`ask: ${state.pending.ask}`)
    console.log(`outcomes: ${state.pending.outcomes.join(', ')}`)
    console.log(`resume: superagent-process resume --run ${state.id} --outcome <${state.pending.outcomes.join('|')}>`)
  }
  if (state.history.length) {
    console.log('history:')
    for (const entry of state.history) console.log(`  - ${entry.step}: ${entry.outcome}`)
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log('usage: superagent-process dry-run --project <root> [--json]\n       superagent-process validate --project <root>\n       superagent-process run --project <root> --input <text> [--run-id <id>] [--json] [--events] [--model <id>]\n       superagent-process resume --run <id> --outcome <outcome> [--json]\n       superagent-process status --run <id> [--json]\n       superagent-process retry --run <id> [--force] [--json]')
    return 0
  }
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'dry-run'
  const allowed = new Set(['--project', '--run', '--outcome', '--input', '--run-id', '--model', '--state-dir', '--json', '--force', '--events', '--notify', '--ticket'])
  for (const arg of args) if (arg.startsWith('--') && !allowed.has(arg.split('=')[0]!) && arg !== '--help') throw new Error(`unknown argument: ${arg}`)
  const json = args.includes('--json')
  const notifier = value(args, '--notify')
  const events = args.includes('--events') || notifier ? async (event: ProcessEvent) => {
    if (args.includes('--events')) console.error(JSON.stringify({
    kind: event.kind,
    run: event.state.id,
    current: event.state.current,
    ...(event.kind === 'wait' ? { step: event.step, ask: event.ask, outcomes: event.outcomes } : {}),
    ...(event.kind === 'blocked' ? { message: event.message } : {}),
  }))
    if (notifier) await new CommandNotifier(notifier).send(event)
  } : undefined
  const stateDir = value(args, '--state-dir') || defaultStateDir()
  if (command === 'dry-run' || command === 'validate') {
    const project = value(args, '--project')
    if (!project) throw new Error('--project is required')
    const instructions = await loadProjectInstructions(realpathSync(resolve(project)))
    const plan = buildPlan(instructions)
    console.log(json ? JSON.stringify(plan, null, 2) : formatPlan(plan))
    return 0
  }
  if (command === 'retry') {
    const id = value(args, '--run')
    if (!id) throw new Error('--run is required')
    const state = await readRun(stateDir, id)
    if (!state) throw new Error(`run not found: ${id}`)
    const instructions = await loadProjectInstructions(state.project)
    const runtime = new ProcessRuntime(instructions, new DefaultStepExecutor(state.project), new GitWorkspaceGuard(state.project, state.base), stateDir, events)
    const result = await runtime.retry(id, args.includes('--force'))
    printState(result.state, json)
    return result.state.status === 'blocked' || result.state.status === 'failed' ? 1 : 0
  }
  if (command === 'status') {
    const id = value(args, '--run')
    if (!id) throw new Error('--run is required')
    const state = await readRun(stateDir, id)
    if (!state) throw new Error(`run not found: ${id}`)
    printState(state, json)
    return 0
  }
  if (command === 'resume') {
    const id = value(args, '--run')
    const outcome = value(args, '--outcome')
    if (!id || !outcome) throw new Error('--run and --outcome are required')
    const state = await readRun(stateDir, id)
    if (!state) throw new Error(`run not found: ${id}`)
    const instructions = await loadProjectInstructions(state.project)
    const runtime = new ProcessRuntime(instructions, new DefaultStepExecutor(state.project), new GitWorkspaceGuard(state.project, state.base), stateDir, events)
    const result = await runtime.resume(id, outcome)
    printState(result.state, json)
    return result.state.status === 'blocked' || result.state.status === 'failed' ? 1 : 0
  }
  if (command === 'run') {
    const project = value(args, '--project')
    if (!project) throw new Error('--project is required')
    const root = realpathSync(resolve(project))
    const instructions = await loadProjectInstructions(root)
    const input = value(args, '--input')
    if (!input) throw new Error('--input is required for run')
    const ticket = value(args, '--ticket') ?? process.env.DSH_SUPERAGENT_TICKET
    const runId = value(args, '--run-id')
    if (runId && !/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error('--run-id may contain only letters, digits, dot, underscore and hyphen')
    if (runId && await readRun(stateDir, runId)) throw new Error(`run already exists: ${runId}`)
    const model = value(args, '--model')
    const runtime = new ProcessRuntime(instructions, new DefaultStepExecutor(root, model), new GitWorkspaceGuard(root), stateDir, events)
    const result = await runtime.start(input, runId, ticket)
    printState(result.state, json)
    return result.state.status === 'blocked' || result.state.status === 'failed' ? 1 : 0
  }
  throw new Error(`unknown command: ${command}`)
}

main().then(code => process.exit(code)).catch((error: unknown) => {
  if (error instanceof InstructionsError) console.error(`blocked: ${error.message}${error.path ? ` (${error.path})` : ''}`)
  else console.error(`blocked: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
})
