/** Builds a read-only plan from loaded project instructions; never runs a step or writes a file. */
import { relative } from 'node:path'
import type { ProcessDefinition, ProcessPlan, ProjectInstructions, PlanStep, NextOn } from './types.ts'

/** Normalizes one next value into target strings. */
function nextTargets(next: string | NextOn[]): string[] {
  return typeof next === 'string' ? [next] : next.map(item => `${item.on}→${item.goto}`)
}

/** Builds a plan, including waits and delivery, without executing anything. */
export function buildPlan(instructions: ProjectInstructions): ProcessPlan {
  const process: ProcessDefinition = instructions.process
  const steps: PlanStep[] = process.steps.map(step => ({
    id: step.id,
    kind: step.wait ? 'wait' : 'run',
    detail: step.wait ? `human: ${step.wait.ask}` : `${step.run!.kind}: ${step.run!.value}`,
    needs: step.needs,
    ...(step.isolation ? { isolation: step.isolation } : {}),
    ...(step.roles?.length ? { roles: step.roles.map(role => ({ id: role.id, ...(role.isolation ? { isolation: role.isolation } : {}), writes: role.writes ?? [] })) } : {}),
    writes: step.writes,
    next: nextTargets(step.next),
  }))
  return {
    project: instructions.root,
    ...(instructions.commit ? { commit: instructions.commit } : {}),
    process: instructions.processPath,
    entry: process.entry,
    delivery: process.delivery,
    steps,
    waits: steps.filter(step => step.kind === 'wait').map(step => step.id),
    files: instructions.files.map(file => relative(instructions.root, file.path)),
  }
}

/** Human-readable dry-run output. */
export function formatPlan(plan: ProcessPlan): string {
  const lines = [
    `project: ${plan.project}`,
    ...(plan.commit ? [`commit: ${plan.commit}`] : []),
    `process: ${plan.process}`,
    `entry: ${plan.entry}`,
    `delivery: push=${plan.delivery.push} pr=${plan.delivery.pr} merge=no`,
    `files: ${plan.files.length}`,
    ...plan.files.map(file => `  - ${file}`),
    'steps:',
  ]
  for (const step of plan.steps) {
    lines.push(`  - ${step.id} [${step.kind}] ${step.detail}`)
    lines.push(`    needs: ${step.needs.join(', ') || 'none'}`)
    if (step.isolation) lines.push(`    isolation: ${step.isolation}`)
    for (const role of step.roles ?? []) lines.push(`    role: ${role.id} isolation=${role.isolation ?? 'inherit'} writes=${role.writes.join(', ') || 'none'}`)
    lines.push(`    writes: ${step.writes.join(', ') || 'none'}`)
    lines.push(`    next: ${step.next.join(', ')}`)
  }
  lines.push(`waits: ${plan.waits.join(', ') || 'none'}`)
  return lines.join('\n')
}
