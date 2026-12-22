import { createHash, randomBytes } from 'node:crypto';

/**
 * Creates a deterministic-session, collision-resistant-run conversation identity
 * for Gemini Desktop task headings (`[GD:<sessionTag>-<runTag>]`).
 */
export function createConversationIdentity({
  sessionId = '',
  runId = '',
  turn = 1,
  activeTags = new Set()
} = {}) {
  const sid = String(sessionId || '');
  const rid = String(runId || '');
  const turnNum = Number.isInteger(turn) && turn >= 1 ? turn : 1;
  const sessionTag = createHash('sha256').update(sid).digest('hex').slice(0, 10);

  let runTag = '';
  let shortTag = '';
  for (let attempt = 0; attempt < 64; attempt++) {
    runTag = randomBytes(5).toString('hex');
    shortTag = `${sessionTag}-${runTag}`;
    const hasCollision = activeTags && typeof activeTags.has === 'function'
      && (activeTags.has(shortTag) || activeTags.has(runTag));
    if (!hasCollision) break;
  }

  function formatPrefix(suffix = '') {
    const rawSuffix = String(suffix || '').trim();
    const normSuffix = rawSuffix ? (rawSuffix.startsWith(':') ? rawSuffix : `:${rawSuffix}`) : '';
    const turnPart = turnNum > 1 ? `:T${turnNum}` : '';
    return `[GD:${shortTag}${turnPart}${normSuffix}]`;
  }

  return {
    sessionId: sid,
    runId: rid,
    turn: turnNum,
    sessionTag,
    runTag,
    shortTag,
    formatPrefix
  };
}
