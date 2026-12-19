/**
 * herdr-dsh — report DeepSeek Harness (DSH) lifecycle state, block reason,
 * session identity, and resume command to Herdr.
 *
 * Inert outside a Herdr pane (`HERDR_ENV !== '1'`) or when invoked as a nested
 * tool subprocess of another agent (`ANTIGRAVITY_SOURCE_METADATA` set).
 *
 * @module herdr-dsh
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'herdr-dsh'

const SOURCE = 'dsh'
const AGENT = 'dsh'
const DEFAULT_RESUME_BIN = 'deepseek'
const DEBUG_LOG = join(tmpdir(), 'dsh-herdr-report.log')

const env = process.env
const enabled = env.HERDR_ENV === '1'
  && env.DSH_HERDR_DISABLE !== '1'
  && !env.ANTIGRAVITY_SOURCE_METADATA
  && typeof env.HERDR_PANE_ID === 'string' && env.HERDR_PANE_ID.length > 0
  && typeof env.HERDR_BIN_PATH === 'string' && env.HERDR_BIN_PATH.length > 0

const agentKey = agent => agent?.id ?? agent?.session?.id ?? agent

function isSubagentSession(session) {
  return session?.origin === 'subagent'
    || (session?.parentSession !== undefined && session?.parentSession !== null)
}

function cleanMessage(value, maxLen = 120) {
  if (typeof value !== 'string') return undefined
  const compact = value.replace(/\s+/g, ' ').trim()
  if (compact.length === 0) return undefined
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact
}

function resolveResumeBuilder(config, profileName) {
  if (config?.resume === false) return () => undefined
  if (Array.isArray(config?.resumePrefix) && config.resumePrefix.length > 0) {
    return id => [...config.resumePrefix, id]
  }
  const explicitBin = typeof config?.resumeBin === 'string' && config.resumeBin.length > 0
    ? config.resumeBin
    : env.DSH_HERDR_RESUME_BIN
  if (explicitBin) return id => [explicitBin, `--resume=${id}`]
  if (config?.resume === undefined && profileName === 'headless') return () => undefined
  if (typeof profileName === 'string' && profileName.length > 0) {
    return id => ['dsh', '--profile', profileName, '--resume', id]
  }
  return id => [DEFAULT_RESUME_BIN, `--resume=${id}`]
}

function createReporter(buildResume) {
  let seq = Date.now() * 1000
  let lastKey = ''
  let sessionId
  const running = new Set()
  const blocked = []

  const state = () => (blocked.length > 0 ? 'blocked' : running.size > 0 ? 'working' : 'idle')

  const send = args => {
    if (env.DSH_HERDR_DEBUG === '1') {
      try { appendFileSync(DEBUG_LOG, `${JSON.stringify(args)}\n`) } catch {}
    }
    try {
      const child = spawn(env.HERDR_BIN_PATH, args, { stdio: 'ignore', detached: true })
      child.on('error', () => {})
      child.unref()
    } catch {}
  }

  const report = (next = state(), force = false) => {
    if (!enabled) return
    const resume = sessionId === undefined ? undefined : buildResume(sessionId)
    const message = next === 'blocked' ? blocked[blocked.length - 1]?.message : undefined
    const key = JSON.stringify([next, sessionId ?? '', resume ?? null, message ?? ''])
    if (!force && key === lastKey) return
    lastKey = key
    seq += 1
    const args = [
      'pane', 'report-agent', env.HERDR_PANE_ID,
      '--source', SOURCE,
      '--agent', AGENT,
      '--state', next,
      '--seq', String(seq),
    ]
    if (message !== undefined) args.push('--message', message)
    if (sessionId !== undefined) args.push('--agent-session-id', sessionId)
    if (resume !== undefined) args.push('--', ...resume)
    send(args)
  }

  const release = () => {
    if (!enabled) return
    seq += 1
    try {
      spawnSync(env.HERDR_BIN_PATH, [
        'pane', 'release-agent', env.HERDR_PANE_ID,
        '--source', SOURCE,
        '--agent', AGENT,
        '--seq', String(seq),
      ], { stdio: 'ignore', timeout: 500 })
    } catch {}
  }

  return {
    release,
    setSession(id) {
      const next = typeof id === 'string' && id.length > 0 ? id : undefined
      if (next === sessionId) return
      sessionId = next
      report(state(), true)
    },
    start(agent) {
      running.add(agentKey(agent))
      report()
    },
    stop(agent) {
      running.delete(agentKey(agent))
      report()
    },
    enterBlocked(message) {
      const token = { message: cleanMessage(message) }
      blocked.push(token)
      report()
      return token
    },
    leaveBlocked(token) {
      const idx = blocked.lastIndexOf(token)
      if (idx !== -1) blocked.splice(idx, 1)
      else blocked.pop()
      report()
    },
  }
}

export function apply(ctx, config = {}) {
  if (!enabled) return

  const profileName = ctx.get?.('profileContext')?.name
  const reporter = createReporter(resolveResumeBuilder(config, profileName))
  const permissionMode = env.DSH_HERDR_PERMISSION_MODE || config?.permissionMode
  const approvalPolicy = env.DSH_HERDR_APPROVAL_POLICY || config?.approvalPolicy

  ctx.on('session/created', session => {
    if (isSubagentSession(session)) return
    reporter.setSession(typeof session?.id === 'string' ? session.id : String(session?.id ?? ''))
  })

  ctx.on('agent/created', ({ agent }) => {
    const session = agent?.session
    if (!session || isSubagentSession(session)) return
    reporter.setSession(typeof session?.id === 'string' ? session.id : String(session?.id ?? ''))
    try {
      if (typeof permissionMode === 'string' && permissionMode.length > 0) {
        const presets = ctx.get?.('permissionPresets')
        if (presets?.set && (!Array.isArray(presets.names) || presets.names.includes(permissionMode))) {
          presets.set(session, permissionMode)
        }
      }
      if (approvalPolicy === 'ask' || approvalPolicy === 'never') {
        ctx.get?.('approval')?.setPolicy?.(agent, approvalPolicy)
      }
    } catch {}
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') reporter.start(agent)
    else if (status === 'idle') reporter.stop(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => reporter.stop(agent))

  // Prepend so we wrap terminal answerers (such as @tomowang/dsh-tui) that claim
  // the waterfall without calling next().
  ctx.on('approval/request', async (request, next) => {
    const tool = request?.toolName ?? 'tool'
    const reason = request?.displayReason?.en ?? request?.reason
    const token = reporter.enterBlocked(reason ? `Approval: ${tool} — ${reason}` : `Approval: ${tool}`)
    try { return await next() } finally { reporter.leaveBlocked(token) }
  }, { prepend: true })

  ctx.on('user-questions/request', async (request, next) => {
    const first = Array.isArray(request?.questions) ? request.questions[0] : undefined
    const label = first?.header || first?.question || 'User input requested'
    const token = reporter.enterBlocked(`Question: ${label}`)
    try { return await next() } finally { reporter.leaveBlocked(token) }
  }, { prepend: true })

  process.once('exit', () => reporter.release())
}
