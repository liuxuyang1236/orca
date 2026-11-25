import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import { readAgentJournalTurn } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { structuredAgentSessionTurnAssistantMessage } from '../../shared/agent-session/requests/structured-agent-session-latest-request'
import type { ReplyRecoveryChat } from './external-conversation-reply-recovery'

// A restart continuation answers its claimed requests with the whole reply: the prose each restart
// cut partway through, then its own. Nothing here is proof of anything: a read that fails, or a cut
// with no reply in progress, gives the continuation's own answer alone, as before.

/** A continuation of a continuation is followed this many cuts back, no further. */
export const RESTART_CUT_CHAIN_MAX = 4

/** The replies restart cuts left partway, oldest first, that a continuation of this cut carries
 *  on: the cut turn's, and each earlier one its own opening continuation's claim names. */
export type RestartCutReplies = (sessionId: string, cutTurnId: string) => Promise<string[]>

export function restartCutReplies(
  chat: () => Pick<ReplyRecoveryChat, 'journalReads'> | null
): RestartCutReplies {
  return async (sessionId, cutTurnId) => {
    const host = chat()
    if (!host) {
      return []
    }
    const replies: string[] = []
    const seen = new Set<string>()
    let next: string | undefined = cutTurnId
    while (next !== undefined && !seen.has(next) && seen.size < RESTART_CUT_CHAIN_MAX) {
      seen.add(next)
      const cut = await readCut(host, sessionId, next)
      if (cut.reply) {
        replies.unshift(cut.reply)
      }
      next = cut.earlier
    }
    return replies
  }
}

/** One cut: the reply its turn was writing when the restart came, and the restart cut its own
 *  opening continuation resumed, if it was one. */
async function readCut(
  chat: Pick<ReplyRecoveryChat, 'journalReads'>,
  sessionId: string,
  cutTurnId: string
): Promise<{ reply?: string; earlier?: string }> {
  // A cut names a turn (by its id or row) or a send no turn took yet.
  const { snapshot } = await (
    await chat.journalReads(sessionId)
  ).operationWindow({
    turnIds: [cutTurnId],
    itemIds: [cutTurnId],
    operationIds: [cutTurnId],
    anchorsOnly: true,
    withoutToolOutput: true
  })
  const turnRow = snapshot.items.findLast(
    (item) => readAgentJournalTurn(item.body)?.turnId === cutTurnId || item.itemId === cutTurnId
  )
  const turn = turnRow && readAgentJournalTurn(turnRow.body)
  const openerId = turn?.userItemId ?? agentJournalSubmissionKey(cutTurnId)
  const opener = snapshot.items.find((item) => item.itemId === openerId)
  const claim = opener?.body.kind === 'message' ? opener.body.connectorClaim : undefined
  const reply = turnRow ? cutReply(snapshot.items, turnRow.itemId) : undefined
  return {
    ...(reply ? { reply } : {}),
    ...(claim?.cutKind === 'restart' ? { earlier: claim.cutTurnId } : {})
  }
}

/** The reply a cut turn was writing when the restart came: only when its last root row is its own
 *  prose. A turn cut inside a tool call had not begun its answer. */
function cutReply(
  items: readonly AgentJournalRenderItem[],
  turnItemId: string
): string | undefined {
  const last = items.findLast(
    (item) =>
      isRootAgentJournalItem(item) &&
      item.turnScope?.kind === 'turn' &&
      item.turnScope.turnItemId === turnItemId
  )
  if (last?.body.kind !== 'message' || last.body.role !== 'assistant') {
    return undefined
  }
  const prose = structuredAgentSessionTurnAssistantMessage(items, turnItemId)
  return prose.trim() ? prose : undefined
}
