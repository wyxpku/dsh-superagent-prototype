/** Project-agnostic process contract types. Step ids and outcomes are opaque strings to the runtime. */

/** A step invokes one project skill or one project command. */
export type StepRun = { kind: 'skill'; value: string } | { kind: 'command'; value: string }

/** A deterministic pause for one human response. */
export interface StepWait {
  for: 'human'
  ask: string
  outcomes: string[]
  record: string
}

/** One transition: when the step returns `on`, continue at `goto`. */
export interface NextOn {
  on: string
  goto: string
}

/** One contract step. `run` and `wait` are mutually exclusive. */
export interface ProcessStep {
  id: string
  run?: StepRun
  wait?: StepWait
  needs: string[]
  isolation?: 'fresh' | 'shared'
  writes: string[]
  produces: string[]
  next: string | NextOn[]
}

/** Delivery capabilities the contract may grant; merge is deliberately not expressible. */
export interface ProcessDelivery {
  push: boolean
  pr: boolean
}

/** A fully validated process definition. */
export interface ProcessDefinition {
  contract: 'superagent.process/v1'
  entry: string
  delivery: ProcessDelivery
  steps: ProcessStep[]
  notify: string[]
}

/** One loaded file in the project instruction graph. */
export interface InstructionFile {
  path: string
  text: string
}

/** The result of loading a project's root AGENTS.md and its local references. */
export interface ProjectInstructions {
  root: string
  commit?: string
  files: InstructionFile[]
  process: ProcessDefinition
  processPath: string
}

/** One step in a dry-run plan. */
export interface PlanStep {
  id: string
  kind: 'run' | 'wait'
  detail: string
  needs: string[]
  writes: string[]
  next: string[]
}

/** A read-only execution plan. */
export interface ProcessPlan {
  project: string
  commit?: string
  process: string
  entry: string
  delivery: ProcessDelivery
  steps: PlanStep[]
  waits: string[]
  files: string[]
}
