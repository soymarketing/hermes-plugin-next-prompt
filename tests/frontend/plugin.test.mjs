// Behaviour of the Desktop half (desktop/plugin.js) against a stub SDK.
// Run: node --test tests/frontend/

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { contribution, expand, find, loadPlugin, makeCtx, PLUGIN_SOURCE, resetCalls, serve, sleep, textOf, view } from './harness.mjs'
import { calls, COMPOSER_AREAS, host, queries } from './stubs/sdk.mjs'

const plugin = await loadPlugin()
const ctx = makeCtx()
plugin.register(ctx)
const strip = contribution(ctx, 'composer.underside')

let stamp = 0
const suggestion = (session_id, text = 'Sigue con el deploy') => ({ text, session_id, timestamp: ++stamp })
const render = () => expand(strip.render())
const pill = () => find(render(), n => n.type === 'button' && n.props?.['aria-label'] !== 'dismiss')
const pillText = () => {
  const button = pill()
  return button ? textOf(button).trim() : null
}
const closeButton = () => find(render(), n => n.props?.role === 'button' || n.props?.['aria-label'] === 'dismiss')
const note = () => find(render(), n => n.props?.role === 'status')
const failure = (session_id, kind) => ({ kind, session_id, timestamp: ++stamp })

test('only imports the SDK, react and react/jsx-runtime', () => {
  const specifiers = [...PLUGIN_SOURCE.matchAll(/^import .* from '([^']+)'/gm)].map(m => m[1])
  assert.deepEqual([...new Set(specifiers)].sort(), ['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'])
})

test('never reaches into app DOM or internal events (catalog rule 8)', () => {
  for (const banned of ['document.', 'querySelector', 'dispatchEvent', 'CustomEvent', 'localStorage', 'hermes:composer']) {
    assert.ok(!PLUGIN_SOURCE.includes(banned), `plugin.js must not use ${banned}`)
  }
})

test('ships opt-in and contributes to composer.underside', () => {
  assert.equal(plugin.id, 'next-prompt')
  assert.equal(plugin.defaultEnabled, false)
  assert.ok(strip && typeof strip.render === 'function')
})

test('shows the pill for the focused chat', () => {
  view('A')
  serve('A', suggestion('A'))
  assert.equal(pillText(), 'Sigue con el deploy')
})

test('another chat working does not hide this chat’s pill', async () => {
  view('A')
  serve('A', suggestion('A', 'Corre los tests'))
  assert.equal(pillText(), 'Corre los tests')
  await sleep(5)
  view('B', true)
  assert.equal(pillText(), null, 'nothing on the busy chat B')
  await sleep(5)
  view('B')
  assert.equal(pillText(), null, 'B has no suggestion of its own')
  view('A')
  assert.equal(pillText(), 'Corre los tests', 'back on A: still there')
  view(null)
  assert.equal(pillText(), null, 'non-chat screen shows nothing')
  view('A')
  assert.equal(pillText(), 'Corre los tests')
})

test('re-checks the backend on mount and pauses polling while busy', () => {
  view('A')
  render()
  assert.equal(queries.last.refetchOnMount, 'always')
  assert.equal(queries.last.enabled, true)
  view('A', true)
  render()
  assert.equal(queries.last.enabled, false)
  view(null)
  render()
  assert.equal(queries.last.enabled, false)
})

test('a new turn in this chat hides the old pill until a fresh one arrives', async () => {
  view('A')
  serve('A', suggestion('A', 'Viejo'))
  assert.equal(pillText(), 'Viejo')
  await sleep(5)
  view('A', true)
  assert.equal(pillText(), null)
  await sleep(5)
  view('A')
  assert.equal(pillText(), null, 'cached pill from before the turn is not resurrected')
  serve('A', suggestion('A', 'Nuevo'))
  assert.equal(pillText(), 'Nuevo')
})

test('a suggestion for another session is never shown', () => {
  view('C')
  serve('C', suggestion('X'))
  assert.equal(pillText(), null)
})

test('click inserts through host.composer.insertText when the host has it', async () => {
  resetCalls()
  host.composer = { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true) }
  view('A')
  serve('A', suggestion('A', 'Inserta esto'))
  await pill().props.onClick()
  assert.deepEqual(calls.insert, [[null, 'Inserta esto', { mode: 'block' }]])
  assert.deepEqual(calls.clip, [])
  assert.equal(pillText(), null, 'used suggestion disappears')
  assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
  delete host.composer
})

test('⌘/Ctrl-click sends through host.composer.submit and skips the composer insert', async () => {
  for (const mods of [{ metaKey: true }, { ctrlKey: true }]) {
    resetCalls()
    const sent = []
    host.composer = {
      insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true),
      submit: (sid, text) => (sent.push([sid, text]), true)
    }
    view('A')
    serve('A', suggestion('A', 'Mándalo ya'))
    await pill().props.onClick(mods)
    assert.deepEqual(sent, [['A', 'Mándalo ya']])
    assert.deepEqual(calls.insert, [])
    assert.equal(pillText(), null, 'used suggestion disappears')
    assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
  }
  delete host.composer
})

test('a plain or Shift/Alt click never sends', async () => {
  for (const ev of [undefined, {}, { shiftKey: true }, { altKey: true }]) {
    resetCalls()
    const sent = []
    host.composer = {
      insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true),
      submit: (sid, text) => (sent.push([sid, text]), true)
    }
    view('A')
    serve('A', suggestion('A', 'Sólo inserta'))
    await pill().props.onClick(ev)
    assert.deepEqual(sent, [])
    assert.deepEqual(calls.insert, [[null, 'Sólo inserta', { mode: 'block' }]])
  }
  delete host.composer
})

test('⌘-click falls back to inserting when submit is unavailable or refuses', async () => {
  const hosts = [
    { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true) },
    { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true), submit: () => false },
    { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true), submit: () => { throw new Error('x') } }
  ]
  for (const composer of hosts) {
    resetCalls()
    host.composer = composer
    view('A')
    serve('A', suggestion('A', 'Respaldo'))
    await pill().props.onClick({ metaKey: true })
    assert.deepEqual(calls.insert, [[null, 'Respaldo', { mode: 'block' }]])
  }
  delete host.composer
})

test('click falls back to the clipboard when insertion is unavailable', async () => {
  const hosts = [undefined, { insertText: async () => false }, { insertText: async () => { throw new Error('x') } }, { insertText: 'nope' }]
  for (const composer of hosts) {
    resetCalls()
    if (composer) host.composer = composer
    else delete host.composer
    view('A')
    serve('A', suggestion('A', 'Copia esto'))
    await pill().props.onClick()
    assert.deepEqual(calls.clip, ['Copia esto'])
    assert.equal(calls.notify[0]?.message, 'copied')
  }
  delete host.composer
})

test('a clipboard failure is reported, not swallowed', async () => {
  resetCalls()
  const original = ctx.os.writeClipboard
  ctx.os.writeClipboard = async () => {
    throw new Error('denied')
  }
  view('A')
  serve('A', suggestion('A'))
  await pill().props.onClick()
  assert.deepEqual(calls.err, ['copyFailed'])
  ctx.os.writeClipboard = original
})

test('× dismisses without using the text', () => {
  resetCalls()
  view('A')
  serve('A', suggestion('A', 'Descártame'))
  let stopped = false
  closeButton().props.onClick({ stopPropagation: () => (stopped = true) })
  assert.ok(stopped, 'the click does not reach the pill')
  assert.equal(pillText(), null)
  assert.deepEqual(calls.clip, [])
  assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
})

test('a failed generation shows a muted note that names the cause', () => {
  for (const kind of ['auth', 'unavailable', 'rate_limit', 'timeout', 'other']) {
    view('A')
    serve('A', null, failure('A', kind))
    assert.equal(pill(), null, 'no pill for a failure')
    assert.equal(textOf(note()).trim(), `failure.${kind}`)
  }
})

test('an unknown failure kind falls back to the generic note', () => {
  view('A')
  serve('A', null, failure('A', 'something-new'))
  assert.equal(textOf(note()).trim(), 'failure.other')
})

test('the failure note can be dismissed and stays dismissed', () => {
  view('A')
  serve('A', null, failure('A', 'auth'))
  closeButton().props.onClick()
  assert.equal(note(), null)
  assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
  render()
  assert.equal(note(), null)
})

test('a suggestion wins over a failure note', () => {
  view('A')
  serve('A', suggestion('A', 'Gana la sugerencia'), failure('A', 'auth'))
  assert.equal(pillText(), 'Gana la sugerencia')
  assert.equal(note(), null)
})

test('a failure for another session is never shown', () => {
  view('A')
  serve('A', null, failure('Z', 'auth'))
  assert.equal(note(), null)
})

test('the failure note is hidden while the chat works', async () => {
  view('A')
  serve('A', null, failure('A', 'timeout'))
  assert.ok(note())
  await sleep(5)
  view('A', true)
  assert.equal(note(), null)
})

// ── a choice: one pill per option ─────────────────────────────────────────

const choice = (session_id, options) => ({ text: options[0], options, session_id, timestamp: ++stamp })
function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  return findAll(node.props?.children, pred, out)
}
const choiceButtons = () => findAll(render(), n => n.type === 'button' && n.props?.['aria-label'] !== 'dismiss')
const choiceTexts = () => choiceButtons().map(b => textOf(b).trim())

test('a choice shows one pill per option, the likely one first', () => {
  view('A')
  serve('A', choice('A', ['Deploy to staging first', 'Go straight to production']))
  assert.deepEqual(choiceTexts(), ['Deploy to staging first', 'Go straight to production'])
})

test('never more than three options, and blanks are skipped', () => {
  view('A')
  serve('A', choice('A', ['Uno', '', 'Dos', 'Tres', 'Cuatro']))
  assert.deepEqual(choiceTexts(), ['Uno', 'Dos', 'Tres'])
})

test('a single option, or a backend without options, keeps the one-pill look', () => {
  view('A')
  serve('A', choice('A', ['Solo una']))
  assert.deepEqual(choiceTexts(), ['Solo una'])
  serve('A', suggestion('A', 'Sin lista'))
  assert.deepEqual(choiceTexts(), ['Sin lista'])
})

const withComposer = () => {
  host.composer = { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true) }
}
const pressed = () => choiceButtons().map(b => b.props['aria-pressed'] === true)
const dismissCalls = () => ctx.restCalls.filter(([path]) => path.startsWith('/dismiss')).length

test('clicking an option adds it to the composer and keeps the row, so several combine', async () => {
  resetCalls()
  withComposer()
  view('A')
  serve('A', choice('A', ['Empieza por las imágenes', 'Empieza por el plugin de chat', 'Empieza por la caché']))
  const dismissed = dismissCalls()
  await choiceButtons()[1].props.onClick()
  assert.deepEqual(calls.insert, [[null, 'Empieza por el plugin de chat', { mode: 'block' }]])
  assert.equal(choiceTexts().length, 3, 'the row stays for more options')
  assert.deepEqual(pressed(), [false, true, false], 'the added option is marked')
  await choiceButtons()[0].props.onClick()
  assert.deepEqual(
    calls.insert.map(([, text]) => text),
    ['Empieza por el plugin de chat', 'Empieza por las imágenes'],
    'each click appends a paragraph (block mode) instead of replacing'
  )
  assert.equal(dismissCalls(), dismissed, 'nothing settled on the server while the row is open')
  delete host.composer
})

test('an option already added is not added twice', async () => {
  resetCalls()
  withComposer()
  view('A')
  serve('A', choice('A', ['Uno solo', 'Otro']))
  const button = choiceButtons()[0]
  await Promise.all([button.props.onClick(), button.props.onClick()])
  await choiceButtons()[0].props.onClick()
  assert.deepEqual(calls.insert.map(([, text]) => text), ['Uno solo'])
  delete host.composer
})

test('the row settles once every option is in', async () => {
  resetCalls()
  withComposer()
  view('A')
  serve('A', choice('A', ['Primera', 'Segunda']))
  await choiceButtons()[0].props.onClick()
  await choiceButtons()[1].props.onClick()
  assert.deepEqual(choiceTexts(), [])
  assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
  delete host.composer
})

test('without the composer API, an option is copied and the row settles', async () => {
  resetCalls()
  delete host.composer
  view('A')
  serve('A', choice('A', ['Copia esta', 'O esta']))
  await choiceButtons()[1].props.onClick()
  assert.deepEqual(calls.clip, ['O esta'])
  assert.deepEqual(choiceTexts(), [])
})

test('⌘/Ctrl-click on an option sends that option', async () => {
  resetCalls()
  const sent = []
  host.composer = {
    insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true),
    submit: (sid, text) => (sent.push([sid, text]), true)
  }
  view('A')
  serve('A', choice('A', ['Make the phone field optional', 'Run an A/B test first']))
  await choiceButtons()[1].props.onClick({ ctrlKey: true })
  assert.deepEqual(sent, [['A', 'Run an A/B test first']])
  assert.deepEqual(calls.insert, [])
  delete host.composer
})

test('the row’s × dismisses every option', () => {
  view('A')
  serve('A', choice('A', ['Opción uno', 'Opción dos']))
  find(render(), n => n.props?.['aria-label'] === 'dismiss').props.onClick()
  assert.deepEqual(choiceTexts(), [])
  assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
})

// ── keybind + palette ─────────────────────────────────────────────────────

const byArea = area => ctx.contributions.filter(c => c.area === area).map(c => c.data)
const keybind = () => byArea('keybinds').find(k => k.id === 'next-prompt.use')
const command = id => byArea('palette').find(p => p.id === id)

test('registers a rebindable keybind and palette commands', () => {
  const k = keybind()
  assert.ok(k, 'keybind registered')
  assert.deepEqual(k.defaults, ['mod+shift+y'])
  assert.equal(k.category, 'composer')
  assert.equal(typeof k.label, 'string')
  assert.equal(command('next-prompt.use').action, 'next-prompt.use', 'palette row shows the live combo')
  assert.ok(command('next-prompt.dismiss'))
})

test('the keybind default does not collide with a built-in desktop binding', () => {
  // Built-in defaults as of Desktop 0.21 (lib/keybinds/actions.ts + read-only composer keys).
  const taken = new Set([
    'mod+shift+m', 'mod+shift+]', 'mod+shift+[', 'mod+shift+0', 'mod+shift+n', 'mod+shift+f', 'mod+shift+b',
    'mod+shift+s', 'mod+shift+l', 'mod+shift+h', 'mod+shift+t', 'mod+shift+k', 'mod+shift+c', 'mod+shift+g',
    'mod+shift+v', 'mod+enter', 'shift+enter', 'mod+k', 'mod+p', 'mod+l', 'mod+z', 'mod+y', 'ctrl+y', 'mod+shift+z'
  ])
  for (const combo of keybind().defaults) assert.ok(!taken.has(combo), `${combo} is taken`)
})

test('the keybind uses the suggestion shown in the focused chat', async () => {
  resetCalls()
  host.composer = { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true) }
  view('A')
  serve('A', suggestion('A', 'Por atajo'))
  render()
  assert.equal(command('next-prompt.use').detail(), 'Por atajo', 'palette row previews the text')
  keybind().run()
  await sleep(1)
  assert.deepEqual(calls.insert, [[null, 'Por atajo', { mode: 'block' }]])
  assert.equal(pillText(), null, 'used suggestion disappears')
  delete host.composer
})

test('with a choice, the keybind adds the most likely option not added yet', async () => {
  resetCalls()
  host.composer = { insertText: async (sid, text, opts) => (calls.insert.push([sid, text, opts]), true) }
  view('A')
  serve('A', choice('A', ['La probable', 'La otra', 'La tercera']))
  render()
  assert.equal(command('next-prompt.use').detail(), 'La probable')
  keybind().run()
  await sleep(1)
  render()
  assert.equal(command('next-prompt.use').detail(), 'La otra', 'the palette previews the next one')
  keybind().run()
  await sleep(1)
  assert.deepEqual(calls.insert.map(([, text]) => text), ['La probable', 'La otra'])
  delete host.composer
})

test('the keybind never acts on another chat’s suggestion', async () => {
  resetCalls()
  view('A')
  serve('A', suggestion('A', 'De A'))
  render()
  view('B') // switched chats; no render yet
  keybind().run()
  await sleep(1)
  assert.deepEqual(calls.clip, [])
  assert.deepEqual(calls.insert, [])
  assert.equal(calls.notify.at(-1)?.message, 'nothingToUse')
})

test('the keybind does nothing while the chat works, or with no suggestion', async () => {
  resetCalls()
  view('A')
  serve('A', suggestion('A', 'Ocupado'))
  render()
  host.state.busy.set(true)
  keybind().run()
  host.state.busy.set(false)
  view('C')
  serve('C', null)
  render()
  keybind().run()
  await sleep(1)
  assert.deepEqual(calls.clip, [])
  assert.equal(calls.notify.filter(n => n.message === 'nothingToUse').length, 2)
})

test('the keybind ignores a failure note', async () => {
  resetCalls()
  view('A')
  serve('A', null, failure('A', 'auth'))
  render()
  keybind().run()
  await sleep(1)
  assert.deepEqual(calls.clip, [])
  assert.ok(note(), 'the note stays')
})

test('palette dismiss clears the visible suggestion', () => {
  resetCalls()
  view('A')
  serve('A', suggestion('A', 'Quítame'))
  render()
  command('next-prompt.dismiss').run()
  assert.equal(pillText(), null)
  assert.deepEqual(ctx.restCalls.at(-1), ['/dismiss?session_id=A', 'POST'])
  assert.deepEqual(calls.clip, [])
})

test('palette generate requests a new suggestion', async () => {
  resetCalls()
  view('A')
  serve('A', null)
  render()
  await command('next-prompt.generate').run()
  assert.deepEqual(ctx.restCalls.at(-1), ['/generate?session_id=A', 'POST'])
})

test('palette generate goes over the plugin RPC when the host has it', async () => {
  resetCalls()
  view('A')
  serve('A', null)
  render()
  const before = ctx.restCalls.length
  const rpc = []
  host.request = async (method, params) => { rpc.push([method, params]); return { ok: true, started: true } }
  try {
    await command('next-prompt.generate').run()
  } finally {
    delete host.request
  }
  assert.deepEqual(rpc, [['plugin.next-prompt.generate', { session_id: 'A' }]])
  assert.equal(ctx.restCalls.length, before, 'no REST call when the RPC answered')
  assert.deepEqual(calls.notify, [])
})

test('palette generate falls back to REST when the RPC is missing', async () => {
  resetCalls()
  view('A')
  serve('A', null)
  render()
  host.request = async () => { throw Object.assign(new Error('Method not found'), { code: -32601 }) }
  try {
    await command('next-prompt.generate').run()
  } finally {
    delete host.request
  }
  assert.deepEqual(ctx.restCalls.at(-1), ['/generate?session_id=A', 'POST'])
})

test('palette generate reports a missing turn from the RPC without calling REST', async () => {
  resetCalls()
  view('A')
  serve('A', null)
  render()
  const before = ctx.restCalls.length
  host.request = async () => ({ ok: false, started: false, reason: 'no_turn' })
  try {
    await command('next-prompt.generate').run()
  } finally {
    delete host.request
  }
  assert.equal(ctx.restCalls.length, before)
  assert.equal(calls.notify.at(-1)?.message, 'nothingToGenerate')
})

test('Tab cycling is opt-in and only offers the focused idle chat', () => {
  const provider = contribution(ctx, 'composer.tabSuggestions').data
  const toggle = command('next-prompt.toggle-tab')
  host.state.focusedSessionId.set('runtime-A')
  view('A')
  serve('A', { ...suggestion('A', 'First'), options: ['First', 'Second'] })
  render()
  assert.equal(provider.resolve(), null)
  toggle.run()
  assert.equal(ctx.storage.get('tabCycle'), true)
  assert.deepEqual(provider.resolve().options, ['First', 'Second'])
  assert.equal(provider.resolve().sessionId, 'runtime-A')
  view('B')
  assert.equal(provider.resolve(), null)
  view('A', true)
  assert.equal(provider.resolve(), null)
  view('A')
  toggle.run()
  assert.equal(provider.resolve(), null)
})

test('older hosts keep the original shortcuts without a Tab command', () => {
  const older = makeCtx()
  const area = COMPOSER_AREAS.tabSuggestions
  delete COMPOSER_AREAS.tabSuggestions
  try {
    plugin.register(older)
    assert.ok(contribution(older, 'keybinds'))
    assert.ok(contribution(older, 'composer.underside'))
    assert.ok(!older.contributions.some(c => c.data?.id === 'next-prompt.toggle-tab'))
  } finally {
    COMPOSER_AREAS.tabSuggestions = area
    older.disposers.forEach(dispose => dispose())
  }
})
