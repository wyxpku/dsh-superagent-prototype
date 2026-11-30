#!/usr/bin/env node
/** CLI for the project-agnostic runtime: dry-run loads AGENTS.md/process.yaml and prints the plan; it never executes a step. */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadProjectInstructions, InstructionsError } from './loader.ts'
import { buildPlan, formatPlan } from './plan.ts'

function value(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  const next = args[index + 1]
  if (!next || next.startsWith('--')) throw new Error(`${name} requires a value`)
  return next
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'dry-run'
  if (command === '--help' || command === '-h' || command === 'help') {
    console.log('usage: superagent-process dry-run --project <root> [--json]\n       superagent-process validate --project <root>')
    return 0
  }
  if (command !== 'dry-run' && command !== 'validate') throw new Error(`unknown command: ${command}`)
  const project = value(args, '--project')
  if (!project) throw new Error('--project is required')
  const root = realpathSync(resolve(project))
  const instructions = await loadProjectInstructions(root)
  const plan = buildPlan(instructions)
  if (args.includes('--json')) console.log(JSON.stringify(plan, null, 2))
  else console.log(formatPlan(plan))
  return 0
}

main().then(code => process.exit(code)).catch((error: unknown) => {
  if (error instanceof InstructionsError) console.error(`blocked: ${error.message}${error.path ? ` (${error.path})` : ''}`)
  else console.error(`blocked: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
})
