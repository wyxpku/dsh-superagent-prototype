/** Executes a validated process contract; it only matches step ids/outcomes as opaque strings. */
import { mkdirSync } from 'node:fs'
import { lockSync } from 'proper-lockfile'
import type { HistoryEntry, NextOn, ProcessStep, ProjectInstructions, RunState, StepExecutor, StepResult, WorkspaceGuard } from './types.ts'
import { defaultStateDir, newRunId, readRun, writeRun } from './state.ts'

const MAX_STEPS = 200

/** Result of advancing a run: either waiting for a human, or terminated. */
export interface AdvanceResult {
  state: RunState
  wait?: { step: string; ask: string; outcomes: string[]; record: string }
}

/** Durable process executor. It knows the contract shape, never the meaning of a step id or outcome. */
export class ProcessRuntime {
  private readonly stateDir: string
  private readonly steps: Map<string, ProcessStep>
  constructor(
    private readonly instructions: ProjectInstructions,
    private readonly executor: StepExecutor,
    private readonly guard?: WorkspaceGuard,
    stateDir: string = defaultStateDir(),
  ) {
    this.stateDir = stateDir
    this.steps = new Map(instructions.process.steps.map(step => [step.id, step]))
  }

  /** Starts a new run and advances until a wait or a terminal state. */
  async start(input: string, id = newRunId()): Promise<AdvanceResult> {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('invalid run id')
    const release = this.lock()
    try { return await this.startLocked(input, id) } finally { release() }
  }

  private async startLocked(input: string, id: string): Promise<AdvanceResult> {
    const state: RunState = {
      id,
      project: this.instructions.root,
      ...(this.instructions.commit ? { commit: this.instructions.commit } : {}),
      process: this.instructions.processPath,
      status: 'running',
      current: this.instructions.process.entry,
      input,
      evidence: {},
      history: [],
    }
    return this.advance(state)
  }

  /** Resumes a waiting run with a declared outcome. */
  async resume(id: string, outcome: string): Promise<AdvanceResult> {
    const release = this.lock()
    try { return await this.resumeLocked(id, outcome) } finally { release() }
  }

  private async resumeLocked(id: string, outcome: string): Promise<AdvanceResult> {
    const state = await readRun(this.stateDir, id)
    if (!state) throw new Error(`run not found: ${id}`)
    if (state.status !== 'waiting' || !state.pending) throw new Error(`run is not waiting: ${state.status}`)
    if (!state.pending.outcomes.includes(outcome)) throw new Error(`outcome ${outcome} is not one of ${state.pending.outcomes.join(', ')}`)
    state.evidence[state.pending.record] = outcome
    state.history.push({ step: state.pending.step, outcome, at: new Date().toISOString() })
    const waiting = this.steps.get(state.pending.step)
    if (!waiting) return this.terminate(state, 'blocked', `unknown waiting step: ${state.pending.step}`)
    const next = this.target(waiting, outcome)
    state.pending = undefined
    state.status = 'running'
    if (!next) return this.terminate(state, 'blocked', `wait ${waiting.id} has no transition for ${outcome}`)
    if (next === 'done') return this.terminate(state, 'done')
    state.current = next
    await this.save(state)
    return this.advance(state)
  }

  /** Reads a run without changing it. */
  status(id: string): Promise<RunState | undefined> { return readRun(this.stateDir, id) }

  private lock(): () => void {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    return lockSync(this.stateDir, { realpath: false, stale: 30 * 60_000, retries: 0 })
  }

  private async save(state: RunState): Promise<void> { await writeRun(this.stateDir, state) }

  private target(step: ProcessStep, outcome: string): string | undefined {
    if (typeof step.next === 'string') return step.next
    return (step.next as NextOn[]).find(item => item.on === outcome)?.goto
  }

  private async advance(state: RunState): Promise<AdvanceResult> {
    for (let count = 0; count < MAX_STEPS; count++) {
      const step = this.steps.get(state.current)
      if (!step) return this.terminate(state, 'blocked', `unknown step: ${state.current}`)
      if (step.wait) {
        state.status = 'waiting'
        state.pending = { step: step.id, ask: step.wait.ask, outcomes: step.wait.outcomes, record: step.wait.record }
        await this.save(state)
        return { state, wait: state.pending }
      }
      state.status = 'running'
      await this.save(state)
      let before: Record<string, string> | undefined
      let result: StepResult
      try {
        before = await this.guard?.before()
        if (before?.base) { state.base = before.base; await this.save(state) }
        result = await this.executor.run({
          project: state.project,
          ...(state.commit ? { commit: state.commit } : {}),
          process: state.process,
          files: this.instructions.files.map(file => file.path),
          runId: state.id,
          step,
          evidence: state.evidence,
          outcomes: typeof step.next === 'string' ? [] : step.next.map(item => item.on),
          input: state.input,
          delivery: this.instructions.process.delivery,
        })
      } catch (error) {
        return this.terminate(state, 'failed', error instanceof Error ? error.message : String(error))
      }
      if (before && this.guard) {
        const violations = await this.guard.verify(before, step.writes)
        if (violations.length) return this.terminate(state, 'blocked', `write scope violated: ${violations.join(', ')}`)
      }
      for (const [key, value] of Object.entries(result.evidence ?? {})) state.evidence[key] = value
      state.evidence[`step:${step.id}:outcome`] = result.outcome
      if (result.output) state.evidence[`step:${step.id}:output`] = result.output
      const entry: HistoryEntry = { step: step.id, outcome: result.outcome, at: new Date().toISOString(), ...(result.evidence ? { evidence: result.evidence } : {}) }
      state.history.push(entry)
      const next = this.target(step, result.outcome)
      if ((result.outcome === 'failed' || result.outcome === 'blocked') && typeof step.next === 'string') {
        return this.terminate(state, result.outcome, `step ${step.id} returned ${result.outcome}`)
      }
      if (!next) {
        if (result.outcome === 'blocked' || result.outcome === 'failed') return this.terminate(state, result.outcome, `step ${step.id} returned ${result.outcome}`)
        return this.terminate(state, 'blocked', `step ${step.id} has no transition for outcome ${result.outcome}`)
      }
      if (next === 'done') return this.terminate(state, 'done')
      state.current = next
      await this.save(state)
    }
    return this.terminate(state, 'blocked', `more than ${MAX_STEPS} steps`)
  }

  private async terminate(state: RunState, status: RunState['status'], message?: string): Promise<AdvanceResult> {
    state.status = status
    state.pending = undefined
    if (message) state.message = message
    await this.save(state)
    return { state }
  }
}
