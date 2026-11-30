/** Validates the superagent.process/v1 contract without knowing any step name. */
import type { NextOn, ProcessDefinition, ProcessStep, ProcessDelivery, StepRun, StepWait } from './types.ts'

/** Error raised when a process definition is malformed or ambiguous. */
export class ProcessError extends Error {
  constructor(message: string, readonly path?: string) {
    super(message)
    this.name = 'ProcessError'
  }
}

export function parseRoles(value: unknown, path: string): import('./types.ts').TeamRole[] {
  if (!Array.isArray(value)) throw new ProcessError('roles must be an array', path)
  const ids = new Set<string>()
  return value.map((item) => {
    if (!isRecord(item)) throw new ProcessError('each role must be an object', path)
    if (typeof item.id !== 'string' || !item.id) throw new ProcessError('role.id must be a non-empty string', path)
    if (ids.has(item.id)) throw new ProcessError(`duplicate role id: ${item.id}`, path)
    ids.add(item.id)
    if (item.prompt !== undefined && typeof item.prompt !== 'string') throw new ProcessError('role.prompt must be a string', path)
    if (item.isolation !== undefined && item.isolation !== 'fresh' && item.isolation !== 'shared') throw new ProcessError('role.isolation must be fresh or shared', path)
    const writes = item.writes === undefined ? [] : strings(item.writes, 'role.writes', path)
    return { id: item.id, ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}), ...(item.isolation === 'fresh' || item.isolation === 'shared' ? { isolation: item.isolation } : {}), ...(writes.length ? { writes } : {}) }
  })
}
function covers(step: string, role: string): boolean {
  if (step === role) return true
  if (!step.endsWith('/**')) return false
  const prefix = step.slice(0, -3)
  return role === prefix || role.startsWith(`${prefix}/`)
}

export const CAPABILITIES = new Set(['claude_code', 'agent_team', 'subagent_claude_code', 'shell'])
const topKeys = new Set(['contract', 'entry', 'delivery', 'steps', 'notify'])
const stepKeys = new Set(['id', 'run', 'wait', 'needs', 'roles', 'isolation', 'writes', 'produces', 'next'])
const reserved = new Set(['done', 'blocked'])
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown, field: string, path: string): string[] => {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.length > 0)) throw new ProcessError(`${field} must be a non-empty string array`, path)
  return value
}

function parseRun(value: unknown, path: string): StepRun {
  if (typeof value !== 'string') throw new ProcessError('run must be a string', path)
  if (value.startsWith('skill:') && value.length > 6) return { kind: 'skill', value: value.slice(6) }
  if (value.startsWith('command:') && value.length > 8) return { kind: 'command', value: value.slice(8) }
  throw new ProcessError('run must start with skill: or command:', path)
}

function parseWait(value: unknown, path: string): StepWait {
  if (!isRecord(value)) throw new ProcessError('wait must be an object', path)
  if (value.for !== 'human') throw new ProcessError('wait.for must be human', path)
  if (typeof value.ask !== 'string' || !value.ask) throw new ProcessError('wait.ask must be a path', path)
  const outcomes = strings(value.outcomes, 'wait.outcomes', path)
  if (new Set(outcomes).size !== outcomes.length) throw new ProcessError('wait.outcomes must be unique', path)
  if (typeof value.record !== 'string' || !value.record) throw new ProcessError('wait.record must be an evidence key', path)
  return { for: 'human', ask: value.ask, outcomes, record: value.record }
}

function parseNext(value: unknown, path: string): string | NextOn[] {
  if (typeof value === 'string' && value.length > 0) return value
  if (!Array.isArray(value) || value.length === 0) throw new ProcessError('next must be a step id or non-empty transition array', path)
  const seen = new Set<string>()
  return value.map((item) => {
    if (!isRecord(item) || typeof item.on !== 'string' || typeof item.goto !== 'string' || !item.on || !item.goto) throw new ProcessError('each next transition needs on and goto strings', path)
    if (seen.has(item.on)) throw new ProcessError(`duplicate next outcome: ${item.on}`, path)
    seen.add(item.on)
    return { on: item.on, goto: item.goto }
  })
}

function targets(next: string | NextOn[]): string[] {
  return typeof next === 'string' ? [next] : next.map(item => item.goto)
}

/** Validates one raw YAML value and returns the normalized definition. */
export function validateProcess(raw: unknown, path = '<process>'): ProcessDefinition {
  if (!isRecord(raw)) throw new ProcessError('process must be an object', path)
  for (const key of Object.keys(raw)) if (!topKeys.has(key)) throw new ProcessError(`unknown top-level key: ${key}`, path)
  if (raw.contract !== 'superagent.process/v1') throw new ProcessError('contract must be superagent.process/v1', path)
  if (typeof raw.entry !== 'string' || !raw.entry) throw new ProcessError('entry must be a step id', path)
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new ProcessError('steps must be a non-empty array', path)
  const delivery: ProcessDelivery = { push: false, pr: false }
  if (raw.delivery !== undefined) {
    if (!isRecord(raw.delivery)) throw new ProcessError('delivery must be an object', path)
    for (const key of Object.keys(raw.delivery)) if (!['push', 'pr'].includes(key)) throw new ProcessError(`delivery.${key} is not expressible`, path)
    for (const key of ['push', 'pr'] as const) {
      if (raw.delivery[key] !== undefined && typeof raw.delivery[key] !== 'boolean') throw new ProcessError(`delivery.${key} must be boolean`, path)
      if (typeof raw.delivery[key] === 'boolean') delivery[key] = raw.delivery[key] as boolean
    }
  }
  const notify = raw.notify === undefined ? [] : strings(raw.notify, 'notify', path)
  for (const kind of notify) if (!['wait', 'done', 'blocked'].includes(kind)) throw new ProcessError(`notify kind is not wait/done/blocked: ${kind}`, path)
  const steps: ProcessStep[] = raw.steps.map((value, index) => {
    if (!isRecord(value)) throw new ProcessError(`steps[${index}] must be an object`, path)
    for (const key of Object.keys(value)) if (!stepKeys.has(key)) throw new ProcessError(`unknown step key: ${key}`, path)
    if (typeof value.id !== 'string' || !value.id) throw new ProcessError('step.id must be a non-empty string', path)
    if (reserved.has(value.id)) throw new ProcessError(`step id is reserved: ${value.id}`, path)
    const hasRun = value.run !== undefined, hasWait = value.wait !== undefined
    if (hasRun === hasWait) throw new ProcessError(`step ${value.id} must have exactly one of run/wait`, path)
    const needs = value.needs === undefined ? [] : strings(value.needs, 'needs', path)
    for (const need of needs) if (!CAPABILITIES.has(need)) throw new ProcessError(`step ${value.id} needs unknown capability: ${need}`, path)
    const roles = value.roles === undefined ? [] : parseRoles(value.roles, path)
    if (value.isolation !== undefined && value.isolation !== 'fresh' && value.isolation !== 'shared') throw new ProcessError(`step ${value.id} isolation must be fresh or shared`, path)
    const writes = value.writes === undefined ? [] : strings(value.writes, `step ${value.id} writes`, path)
    if (hasRun && value.writes === undefined) throw new ProcessError(`step ${value.id} writes must be a non-empty string array`, path)
    const produces = value.produces === undefined ? [] : strings(value.produces, `step ${value.id} produces`, path)
    const run = hasRun ? parseRun(value.run, path) : undefined
    if (roles.length && run?.kind !== 'skill') throw new ProcessError(`step ${value.id} roles require a skill step`, path)
    const effectiveIsolation = value.isolation ?? 'shared'
    for (const role of roles) {
      for (const write of role.writes ?? []) if (!writes.some(stepWrite => covers(stepWrite, write))) throw new ProcessError(`role ${role.id} write is not in step writes: ${write}`, path)
      if (role.isolation && role.isolation !== effectiveIsolation) throw new ProcessError(`role ${role.id} isolation must match the step isolation`, path)
    }
    return {
      id: value.id,
      ...(run ? { run } : { wait: parseWait(value.wait, path) }),
      needs,
      ...(roles.length ? { roles } : {}),
      ...(value.isolation === 'fresh' || value.isolation === 'shared' ? { isolation: value.isolation } : {}),
      writes,
      produces,
      next: parseNext(value.next, path),
    }
  })
  const ids = new Set<string>()
  for (const step of steps) {
    if (ids.has(step.id)) throw new ProcessError(`duplicate step id: ${step.id}`, path)
    ids.add(step.id)
  }
  if (!ids.has(raw.entry)) throw new ProcessError(`entry is not a step: ${raw.entry}`, path)
  for (const step of steps) {
    for (const target of targets(step.next)) {
      if (target !== 'done' && !ids.has(target)) throw new ProcessError(`step ${step.id} points to unknown step: ${target}`, path)
    }
    if (step.wait && step.wait.outcomes.some(outcome => reserved.has(outcome))) throw new ProcessError(`step ${step.id} wait outcome is reserved`, path)
    if (typeof step.next !== 'string') {
      const waitOutcomes = new Set(step.wait?.outcomes ?? [])
      for (const item of step.next) if (step.wait && !waitOutcomes.has(item.on)) throw new ProcessError(`step ${step.id} transition outcome not declared: ${item.on}`, path)
    }
  }
  const reachable = new Set<string>()
  const queue = [raw.entry]
  while (queue.length) {
    const id = queue.shift()!
    if (reachable.has(id)) continue
    reachable.add(id)
    const step = steps.find(item => item.id === id)!
    queue.push(...targets(step.next).filter(target => target !== 'done'))
  }
  const unreachable = steps.filter(step => !reachable.has(step.id)).map(step => step.id)
  if (unreachable.length) throw new ProcessError(`unreachable steps: ${unreachable.join(', ')}`, path)
  return { contract: 'superagent.process/v1', entry: raw.entry, delivery, steps, notify }
}
