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

/** One role slot of an `agent_team` step; role ids are project-defined strings. */
export interface TeamRole {
  id: string
  prompt?: string
  isolation?: 'fresh' | 'shared'
  writes?: string[]
}

/** One contract step. `run` and `wait` are mutually exclusive. */
export interface ProcessStep {
  id: string
  run?: StepRun
  wait?: StepWait
  needs: string[]
  roles?: TeamRole[]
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
  processHash: string
}

/** One step in a dry-run plan. */
export interface PlanStep {
  id: string
  kind: 'run' | 'wait'
  detail: string
  needs: string[]
  isolation?: 'fresh' | 'shared'
  roles?: { id: string; isolation?: 'fresh' | 'shared'; writes: string[] }[]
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

/** Durable run status. */
export type RunStatus = 'running' | 'waiting' | 'done' | 'blocked' | 'failed'

/** One executed step in a run history. */
export interface HistoryEntry {
  step: string
  outcome: string
  at: string
  evidence?: Record<string, string>
}

/** Serializable run state; the runtime never interprets step ids or outcomes beyond the contract. */
export interface RunState {
  id: string
  project: string
  commit?: string
  base?: string
  process: string
  processHash?: string
  ticket?: string
  status: RunStatus
  current: string
  input: string
  pending?: { step: string; ask: string; outcomes: string[]; record: string }
  evidence: Record<string, string>
  history: HistoryEntry[]
  message?: string
}

/** What a step runner receives; no process-specific business terms. */
export interface StepContext {
  project: string
  commit?: string
  process: string
  files: string[]
  runId: string
  step: ProcessStep
  evidence: Record<string, string>
  outcomes: string[]
  roles: TeamRole[]
  input: string
  delivery: ProcessDelivery
  signal?: AbortSignal
}

/** Result of one step. `outcome` must match a declared transition or `done`. */
export interface StepResult {
  outcome: string
  evidence?: Record<string, string>
  output?: string
}

/** Executes one run step. */
export interface StepExecutor {
  run(context: StepContext): Promise<StepResult>
}

/** Optional write-scope guard around one step. */
export interface WorkspaceGuard {
  before(): Promise<Record<string, string>>
  verify(before: Record<string, string>, writes: string[]): Promise<string[]>
  rollback?(violations: string[]): Promise<void>
}

/** Notifications the runtime emits: wait, done, blocked; no progress chatter. */
export type ProcessEvent =
  | { kind: 'wait'; state: RunState; step: string; ask: string; outcomes: string[] }
  | { kind: 'done'; state: RunState }
  | { kind: 'blocked'; state: RunState; message: string }

/** Event consumer; may be async because a notification sink can wait. */
export type ProcessEventListener = (event: ProcessEvent) => void | Promise<void>
