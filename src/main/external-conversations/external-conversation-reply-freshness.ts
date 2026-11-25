import { createHash } from 'node:crypto'
import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type {
  JournalConnectorReplyFill,
  JournalConnectorReplyRow
} from '../../shared/agent-session/journal/journal-connector-reply'
import { replyRowMessage } from './external-conversation-reply-evidence'

// Answers too old to post (item 964). An answer recovery finds long after its turn ended, or one to
// a request a day old, reaches a thread that has moved on; its request closes `quiet` instead (the
// cloud closes it and posts nothing), with why kept in the row's local expired_reason.

/** A fill recovery makes from an ended turn posts only if that turn ended at most this long ago. */
export const REPLY_FRESH_MS = 60 * 60_000

/** A request admitted longer ago than this, when recovery or a restart continuation fills it,
 *  closes quietly however fresh its answer. */
export const REPLY_REQUEST_MAX_AGE_MS = 24 * 60 * 60_000

export type ReplyStaleness =
  | { kind: 'stale_answer'; endedAt: number }
  | { kind: 'old_request'; admittedAt: number }

/** Why a fill is too old to post, or null. An unknown time never makes it too old: a missing date
 *  loses no answer. */
export function replyStaleness(input: {
  endedAt: number | undefined
  admittedAt: number | undefined
  now: number
}): ReplyStaleness | null {
  const { endedAt, admittedAt, now } = input
  if (admittedAt !== undefined && now - admittedAt > REPLY_REQUEST_MAX_AGE_MS) {
    return { kind: 'old_request', admittedAt }
  }
  if (endedAt !== undefined && now - endedAt > REPLY_FRESH_MS) {
    return { kind: 'stale_answer', endedAt }
  }
  return null
}

/** When a row's request was admitted: its own date, or for a row an older build wrote, when its
 *  message reached the journal. */
export const replyRowAdmittedAt = (
  items: readonly AgentJournalRenderItem[],
  row: JournalConnectorReplyRow
): number | undefined => row.admittedAt ?? replyRowMessage(items, row)?.observedAt

/** A row a usage-limit pause told its thread to wait for is answered whenever the pause ends. */
export const mayGoStale = (row: JournalConnectorReplyRow): boolean =>
  row.cut?.kind !== 'usage_limit'

/** A status close recovery tells (a cut, a lost or rejected send, a deleted chat) closes quietly
 *  once its request is a day old: by then the thread has moved on. */
export function quietIfOld(
  row: JournalConnectorReplyRow,
  fill: JournalConnectorReplyFill,
  admittedAt: number | undefined,
  now: number
): JournalConnectorReplyFill {
  const staleness = mayGoStale(row) ? replyStaleness({ endedAt: undefined, admittedAt, now }) : null
  return staleness ? settleStale(fill, staleness, row.sessionId, now) : fill
}

let settledQuietly = 0

/** Requests this process closed quietly as too old to post. */
export function staleRepliesSettled(): number {
  return settledQuietly
}

/** The fill as a quiet close, keeping its key, expected state and answer key; counted and logged. */
export function settleStale(
  fill: JournalConnectorReplyFill,
  staleness: ReplyStaleness,
  sessionId: string,
  now: number
): JournalConnectorReplyFill {
  settledQuietly += 1
  console.warn('[connector] closed a Slack request without posting its answer', {
    sessionId,
    delivery: createHash('sha256').update(fill.deliveryId).digest('hex').slice(0, 12),
    reason: staleness.kind,
    settled: settledQuietly
  })
  return {
    account: fill.account,
    deliveryId: fill.deliveryId,
    ...(fill.expect ? { expect: fill.expect } : {}),
    outcome: 'quiet',
    answerDeliveryId: fill.answerDeliveryId,
    ...(fill.turnItemId === undefined ? {} : { turnItemId: fill.turnItemId }),
    ...(fill.turnStartedAt === undefined ? {} : { turnStartedAt: fill.turnStartedAt }),
    expiredReason: staleReason(staleness, fill.outcome, now)
  }
}

function staleReason(staleness: ReplyStaleness, outcome: string, now: number): string {
  const at = (ms: number) => new Date(ms).toISOString()
  return staleness.kind === 'stale_answer'
    ? `stale_answer: ${outcome} ended at ${at(staleness.endedAt)}, filled at ${at(now)}`
    : `old_request: ${outcome} for a request admitted at ${at(staleness.admittedAt)}, filled at ${at(now)}`
}
