/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { relative, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import { buildPlan } from '../../process/plan.ts'
import { loadProjectInstructions } from '../../process/loader.ts'
import { ProcessRuntime } from '../../process/runtime.ts'
import { DefaultStepExecutor } from '../../process/runner.ts'
import { GitWorkspaceGuard } from '../../process/guard.ts'
import { defaultStateDir, readRun } from '../../process/state.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    tool({
      name: 'orchestrator_process',
      description: 'Dry-run and validate the project-defined process contract for this ticket\'s project. Read-only: it loads AGENTS.md and the exactly one superagent.process/v1 definition and returns the plan; it never executes a step, writes a file, pushes, or merges.',
      schema: z.object({
        op: z.enum(['dry-run', 'validate', 'start', 'resume', 'status']).default('dry-run').describe('dry-run/validate are read-only; start runs until a wait or terminal state; resume answers a wait; status reads a run.'),
        project: z.string().optional().describe('Project root inside the ticket execution directory; omit to use that directory.'),
        input: z.string().optional().describe('start: the task input injected into the first step.'),
        run_id: z.string().optional().describe('resume/status: the run id returned by start.'),
        outcome: z.string().optional().describe('resume: one declared wait outcome.'),
        model: z.string().optional().describe('start/resume: optional Claude model id.'),
      }).strict(),
      execute: async args => {
        const base = realpathSync(ticket.execution?.directory ?? process.env.DSH_SUPERAGENT_DIR ?? '')
        if (!base) throw new Error('no ticket execution directory')
        const root = realpathSync(args.project ? resolve(base, args.project) : base)
        const rel = relative(base, root)
        if (rel.startsWith('..')) throw new Error('project must be inside the ticket execution directory')
        const stateDir = defaultStateDir()
        if (args.op === 'dry-run' || args.op === 'validate') {
          const instructions = await loadProjectInstructions(root)
          return { op: args.op, ...buildPlan(instructions) }
        }
        if (args.op === 'status') {
          if (!args.run_id) throw new Error('status needs run_id')
          const state = await readRun(stateDir, args.run_id)
          if (!state) throw new Error(`run not found: ${args.run_id}`)
          if (!state.project.startsWith(`${base}/`) && state.project !== base) throw new Error('run belongs to another ticket')
          return state
        }
        if (args.op === 'resume') {
          if (!args.run_id || !args.outcome) throw new Error('resume needs run_id and outcome')
          const existing = await readRun(stateDir, args.run_id)
          if (!existing) throw new Error(`run not found: ${args.run_id}`)
          const project = existing.project
          if (project !== base && !project.startsWith(`${base}/`)) throw new Error('run belongs to another ticket')
          const instructions = await loadProjectInstructions(project)
          const runtime = new ProcessRuntime(instructions, new DefaultStepExecutor(project, args.model), new GitWorkspaceGuard(project, existing.base), stateDir)
          return (await runtime.resume(args.run_id, args.outcome)).state
        }
        if (!args.input) throw new Error('start needs input')
        const instructions = await loadProjectInstructions(root)
        const runtime = new ProcessRuntime(instructions, new DefaultStepExecutor(root, args.model), new GitWorkspaceGuard(root), stateDir)
        return (await runtime.start(args.input, args.run_id)).state
      },
    }),
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
