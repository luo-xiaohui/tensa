import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Setup } from '../types'

// Null until the conversation has used Tensa: only then is there a panel to go back to.
const setup = atom({ plugin: 'tensa-panel', key: 'setup' } as const, null)
const isOpening = atom({ plugin: 'tensa-panel', key: 'isOpening' } as const, false)

const TENSA = /^mcp__(.*tensa.*)__subagent_/

// A press asks for the panel. The next step calls the list tool in place of the model, which sends no request.
let isWanted = false

function textIn(isChinese: boolean) {
  return isChinese
    ? { open: '打开Tensa子代理面板', opening: '正在打开…', opened: 'Tensa 面板已打开。' }
    : { open: 'Open the Tensa subagent panel', opening: 'Opening…', opened: 'The Tensa panel is open.' }
}

async function learn($: EngineInterface, used: string) {
  const server = TENSA.exec(used)?.[1]
  if (!server) return
  const next: Setup = { tool: `mcp__${server}__subagent_list`, isShort: false, isChinese: true }
  try {
    const result = await $.mcp.call(server, 'subagent_list', { panel: true })
    const block = result.content[0]
    // A connection that is older than the last update does not know `panel` and gets the plain list call.
    if (!result.isError && block && 'text' in block) {
      const answer = JSON.parse(String(block.text))
      next.isShort = answer.opened === true
      next.isChinese = answer.language !== 'en'
    }
  } catch {}
  await update($, setup, () => next)
}

function start($: EngineInterface, text: string) {
  // Settles when the turn ends, so nobody waits for it.
  void $.prompt.submit({ text, asUser: true }).catch(async () => {
    isWanted = false
    await update($, isOpening, () => false)
  })
}

export const register: Register = on => {
  let callId = ''
  let ownTurn = ''

  on('session.start', async ($, e, next) => {
    await update($, isOpening, () => false)
    let used = ''
    for (const message of await $.session.messages()) {
      for (const use of message.toolUses) if (TENSA.test(use.tool)) used = use.tool
    }
    if (used !== '') await learn($, used)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (!TENSA.test(e.tool)) return next(e)
    const ran = await next(e)
    if ((await read($, setup)) === null) await learn($, e.tool)
    if (e.tool_use_id === callId) {
      callId = ''
      // Refused, for example without the permission rule: the turn goes on and the model answers the request itself.
      if ('deny' in ran || ran.isError) ownTurn = ''
      await update($, isOpening, () => false)
    }
    return ran
  })

  on('turn.step', async function* ($, e, next) {
    const how = e.agentId === undefined ? await read($, setup) : null
    if (how === null) return yield* next(e)
    if (isWanted) {
      isWanted = false
      callId = `toolu_tensa_${crypto.randomUUID().replaceAll('-', '')}`
      if (e.index === 0) ownTurn = e.turnId
      const input = how.isShort ? { panel: true } : { limit: 1 }
      yield { kind: 'tool', index: 0, id: callId, name: how.tool }
      yield { kind: 'input', index: 0, json: JSON.stringify(input) }
      yield { kind: 'stop', stopReason: 'tool_use', usage: null }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: how.tool, input }], stopReason: 'tool_use', usage: null }
    }
    if (ownTurn === e.turnId) {
      ownTurn = ''
      const answer = textIn(how.isChinese).opened
      yield { kind: 'text', index: 0, text: answer }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      ownTurn = ''
      // Pressed during the last step: no other step took the call, so it gets a turn of its own.
      if (isWanted) start($, textIn((await read($, setup))?.isChinese !== false).open)
      else await update($, isOpening, () => false)
    }
    return next(e)
  })

  // The press needs a prompt and an answer to hold its turn. Both stay in the transcript, neither is worth a line.
  on('ui.render', { component: 'UserMessage' }, ($, e, next) => {
    const { origin } = e.props
    if (e.surface !== 'desktop' || origin.kind !== 'plugin' || origin.name !== 'tensa-panel') return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => {
    const text = e.props.text.trim()
    if (e.surface !== 'desktop' || (text !== textIn(true).opened && text !== textIn(false).opened)) return next(e)
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const how = await read($, setup)
    // Only the desktop app shows the panel.
    if (e.surface !== 'desktop' || e.props.hasSurvey || how === null) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const text = textIn(how.isChinese)
    if (await read($, isOpening)) return <Box><Text dimColor>{text.opening}</Text></Box>
    const isWorking = e.props.isWorking
    const open = async () => {
      if (await read($, isOpening)) return
      await update($, isOpening, () => true)
      if (!how.isShort) await learn($, how.tool)
      isWanted = true
      // A running turn takes the call at its next step. An idle conversation needs a turn to hold it.
      if (!isWorking) start($, text.open)
    }
    return <Box><Button key="open" plain dimColor label={text.open} onPress={open} /></Box>
  })
}
