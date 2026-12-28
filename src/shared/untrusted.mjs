import { randomBytes } from 'node:crypto';

export function wrapUntrusted(text) {
  if (typeof text !== 'string' || !text) return text || '';
  const nonce = randomBytes(8).toString('hex');
  return `<<<SUBAGENT_OUTPUT_BEGIN:${nonce}>>>\n${text}\n<<<SUBAGENT_OUTPUT_END:${nonce}>>>`;
}
