/**
 * Next Prompt — desktop half.
 *
 * After a turn finishes, polls this plugin's Python backend (through
 * `ctx.rest`, which routes to the right backend and carries auth) for an
 * AI-generated follow-up and shows it as a subtle pill below the composer
 * (one pill per option, up to three, when the agent offered a choice; a
 * click adds that option and keeps the row, so several combine into one
 * message).
 * Click → the text goes into the composer (not sent) through the SDK's
 * `host.composer`, or to the clipboard on hosts without it. ⌘/Ctrl-click sends
 * it straight away through `host.composer.submit`. × → dismiss.
 * When the suggestion could not be generated, a muted note says why instead.
 */

import { atom, cn, Codicon, COMPOSER_AREAS, haptic, host, KEYBINDS_AREA, PALETTE_AREA, Tip, usePluginI18n, useQuery, useValue } from '@hermes/plugin-sdk'
import { useEffect } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'next-prompt'

/** Set in register(); components read it (ctx.rest is plugin-scoped). */
let pluginCtx = null

/** `${storedSessionId}:${kind}:${timestamp}` the user dismissed or used. */
const $handled = atom(null)
/** handledKey → indexes of a choice row's options already put in the
 *  composer (the row stays so more can be added). Last few rows only. */
const $added = atom({})
const MAX_ADDED_ROWS = 20
/** storedSessionId → last epoch ms that chat was seen working. Data fetched
 *  before then predates the turn and waits for a fresh fetch. The backend is
 *  the authority on "still pending" (it drops the suggestion the moment the
 *  user sends their own message), so this only guards the local cache. */
const busySeenAt = new Map()
/** Epoch ms when the focused chat last went idle — drives poll cadence. */
let idleSinceMs = 0
let reportedError = false

const FAST_POLL_MS = 2000
const SLOW_POLL_MS = 20000
const FAST_WINDOW_MS = 45000
const FAILURE_KINDS = new Set(['auth', 'unavailable', 'rate_limit', 'timeout', 'other'])
const MAX_OPTIONS = 3
// Unused by the app, its editors and the OS menus; a primary-modifier chord
// also fires while typing in the composer. Rebindable in Settings → Keybinds;
// the palette row shows the live binding.
const USE_COMBO = 'mod+shift+y'

/** What the strip shows right now, for the keybind and palette commands:
 *  `{ storedId, suggestion, handledKey }` or null. Written during render. */
let visible = null

// ── composer insertion ───────────────────────────────────────────────────
// SDK only. `host.composer.insertText` (Desktop plugin SDK hook 1, #116305)
// places the text in the focused composer without sending it and focuses the
// caret; it resolves false when no composer can take it. Hosts without the
// hook fall back to the clipboard. The app's composer DOM and internal event
// bus are never touched.
async function insertIntoComposer(text) {
  const composer = host.composer
  if (!composer || typeof composer.insertText !== 'function') return false
  try {
    return (await composer.insertText(null, text, { mode: 'block' })) === true
  } catch {
    return false
  }
}

// ── backend ──────────────────────────────────────────────────────────────

/** `{ suggestion, error }` for one session (see dashboard/plugin_api.py). */
async function fetchState(storedId) {
  const data = await pluginCtx.rest(`/suggestion?session_id=${encodeURIComponent(storedId)}`)
  return { suggestion: (data && data.suggestion) || null, error: (data && data.error) || null }
}

function dismissOnServer(storedId) {
  if (!storedId || !pluginCtx) return
  pluginCtx.rest(`/dismiss?session_id=${encodeURIComponent(storedId)}`, { method: 'POST' }).catch(() => {})
}

// ── actions (pill click, keybind, palette) ───────────────────────────────

function finish(entry) {
  $handled.set(entry.handledKey)
  if (visible && visible.handledKey === entry.handledKey) visible = null
  dismissOnServer(entry.storedId)
}

/** Send the text as a message right away. Only an explicit ⌘/Ctrl-click asks
 *  for this; every other path stays "put it in the composer, you decide". */
function sendFromComposer(storedId, text) {
  const composer = host.composer
  if (!storedId || !composer || typeof composer.submit !== 'function') return false
  try {
    return composer.submit(storedId, text) === true
  } catch {
    return false
  }
}

/** ⌘-click (Mac) or Ctrl-click (elsewhere) on the pill. */
const wantsSend = event => Boolean(event && (event.metaKey || event.ctrlKey))

/** Every reply to show, most likely first. Backends before 0.3.6 send only
 *  `text`. */
function optionsOf(suggestion) {
  const listed = Array.isArray(suggestion.options)
    ? suggestion.options.filter(item => typeof item === 'string' && item.trim())
    : []
  return (listed.length ? listed : [suggestion.text]).slice(0, MAX_OPTIONS)
}

/** Hosts without the composer API: the clipboard, with a notice. */
async function copyFallback(text) {
  if (!pluginCtx) return
  try {
    await pluginCtx.os.writeClipboard(text)
    host.notify({ kind: 'info', message: pluginCtx.i18n.t('copied') })
  } catch (error) {
    host.notifyError(error, pluginCtx.i18n.t('copyFailed'))
  }
}

/** Use one reply and settle the suggestion: the single pill, and ⌘/Ctrl-click
 *  (send now) on any option. */
async function useSuggestion(entry, { send = false, text = entry.suggestion.text } = {}) {
  finish(entry)
  // If sending is unavailable, fall back to the normal insert so nothing is lost.
  if (send && sendFromComposer(entry.storedId, text)) return
  if (await insertIntoComposer(text)) return
  await copyFallback(text)
}

const addedFor = handledKey => $added.get()[handledKey] || []

function setAdded(handledKey, indexes) {
  const rows = Object.entries({ ...$added.get(), [handledKey]: indexes })
  $added.set(Object.fromEntries(rows.slice(-MAX_ADDED_ROWS)))
}

/** A choice row: append one option to the composer (the host's 'block' mode
 *  adds a paragraph at the end, never replaces) and keep the row, so several
 *  options combine into one message. The row settles once every option is
 *  in, on ×, or when the message is sent. Without the composer API it falls
 *  back to the one-shot copy. */
async function addOption(entry, index) {
  const options = optionsOf(entry.suggestion)
  const text = options[index]
  const before = addedFor(entry.handledKey)
  if (text == null || before.includes(index)) return
  setAdded(entry.handledKey, [...before, index]) // before the await: a double click adds once
  if (!(await insertIntoComposer(text))) {
    setAdded(entry.handledKey, addedFor(entry.handledKey).filter(i => i !== index))
    finish(entry)
    await copyFallback(text)
    return
  }
  if (addedFor(entry.handledKey).length >= options.length) finish(entry)
}

/** Index of the option the keybind and the palette act on: the most likely
 *  one not yet added. */
function nextOption(entry) {
  const added = addedFor(entry.handledKey)
  const index = optionsOf(entry.suggestion).findIndex((_, i) => !added.includes(i))
  return index < 0 ? 0 : index
}

/** The suggestion on screen for the focused chat, if any. Read at call time,
 *  so a stale render never acts on another chat. */
function current() {
  const focused = host.state.focusedStoredSessionId.get()
  if (!visible || !focused || visible.storedId !== focused || host.state.busy.get()) return null
  return visible
}

function useVisibleSuggestion() {
  const entry = current()
  if (!entry) {
    if (pluginCtx) host.notify({ kind: 'info', message: pluginCtx.i18n.t('nothingToUse') })
    return
  }
  haptic('tap')
  if (optionsOf(entry.suggestion).length > 1) void addOption(entry, nextOption(entry))
  else void useSuggestion(entry)
}

function dismissVisibleSuggestion() {
  const entry = current()
  if (entry) finish(entry)
}

// The gateway's plugin RPC runs the handler where the plugin's hooks run, so it
// reaches the cached turn even when the dashboard API is in another process.
// Backends without it (older hosts, a dashboard with no gateway session
// authority) fall back to REST, which queues the request for the hooks' process.
async function requestGenerate(sessionId) {
  if (typeof host.request === 'function') {
    try {
      const res = await host.request('plugin.next-prompt.generate', { session_id: sessionId })
      if (res && typeof res === 'object') return res
    } catch {
      // fall through to the REST route
    }
  }
  return pluginCtx.rest(`/generate?session_id=${encodeURIComponent(sessionId)}`, { method: 'POST' })
}

async function generateVisibleSuggestion() {
  const focused = host.state.focusedStoredSessionId.get()
  if (!focused || !pluginCtx || host.state.busy.get()) return
  try {
    const res = await requestGenerate(focused)
    if (res && res.started) {
      $handled.set(null)
      idleSinceMs = Date.now()
      return
    }
    const key = res && res.reason === 'unavailable' ? 'generateUnavailable' : 'nothingToGenerate'
    host.notify({ kind: 'info', message: pluginCtx.i18n.t(key) })
  } catch (error) {
    host.notifyError(error, pluginCtx.i18n.t('generateFailed'))
  }
}

// ── UI ───────────────────────────────────────────────────────────────────

const rowClass = 'flex min-w-0 items-center justify-start'
const closeClass = 'ml-1 shrink-0 rounded-full p-0.5 opacity-50 hover:opacity-100'

function SuggestionPill({ storedId, suggestion, handledKey }) {
  const t = usePluginI18n(ID)
  const entry = { storedId, suggestion, handledKey }

  const onUse = event => {
    haptic('tap')
    return useSuggestion(entry, { send: wantsSend(event) })
  }

  const onDismiss = event => {
    event.stopPropagation()
    finish(entry)
  }

  return jsx('div', {
    className: rowClass,
    children: jsx(Tip, {
      label: t('tip'),
      children: jsxs('button', {
        type: 'button',
        className: cn(
          'group/np flex min-w-0 max-w-full items-center gap-1.5 rounded-full',
          'border border-(--ui-stroke-secondary) px-3 py-1',
          'text-[0.8125rem] text-(--ui-text-secondary)',
          'transition-colors duration-150 hover:border-(--ui-accent) hover:text-(--ui-accent)'
        ),
        onClick: onUse,
        children: [
          jsx(Codicon, { name: 'sparkle', className: 'shrink-0 text-[0.75rem] opacity-70' }),
          jsx('span', { className: 'truncate', children: suggestion.text }),
          jsx('span', {
            role: 'button',
            'aria-label': t('dismiss'),
            className: closeClass,
            onClick: onDismiss,
            children: jsx(Codicon, { name: 'close', className: 'text-[0.625rem]' })
          })
        ]
      })
    })
  })
}

const choiceClass = cn(
  'flex min-w-0 max-w-full items-center gap-1.5 rounded-full',
  'border border-(--ui-stroke-secondary) px-3 py-1',
  'text-[0.8125rem] text-(--ui-text-secondary)',
  'transition-colors duration-150 hover:border-(--ui-accent) hover:text-(--ui-accent)'
)

/** The agent offered a choice: one pill per option, the likely one first and
 *  marked, and one × for the whole row. An option already in the composer
 *  shows a check. */
function SuggestionChoices({ storedId, suggestion, handledKey, options }) {
  const t = usePluginI18n(ID)
  const entry = { storedId, suggestion, handledKey }
  const added = useValue($added)[handledKey] || []

  const choice = (text, index) => {
    const isAdded = added.includes(index)
    const icon = isAdded ? 'check' : index === 0 ? 'sparkle' : null
    return jsx(
      Tip,
      {
        label: t('tipChoice'),
        children: jsxs('button', {
          type: 'button',
          'aria-pressed': isAdded,
          className: cn(choiceClass, isAdded && 'border-(--ui-accent) text-(--ui-accent)'),
          onClick: event => {
            haptic('tap')
            if (wantsSend(event)) return useSuggestion(entry, { send: true, text })
            return addOption(entry, index)
          },
          children: [
            icon ? jsx(Codicon, { name: icon, className: 'shrink-0 text-[0.75rem] opacity-70' }) : null,
            jsx('span', { className: 'truncate', children: text })
          ]
        })
      },
      `${index}:${text}`
    )
  }

  return jsxs('div', {
    className: cn(rowClass, 'flex-wrap gap-1.5'),
    children: [
      ...options.map(choice),
      jsx('button', {
        type: 'button',
        'aria-label': t('dismiss'),
        className: closeClass,
        onClick: () => finish(entry),
        children: jsx(Codicon, { name: 'close', className: 'text-[0.625rem]' })
      })
    ]
  })
}

/** Muted, dismissible note in the pill's place when generation failed. */
function FailureNote({ storedId, failure, handledKey }) {
  const t = usePluginI18n(ID)
  const kind = FAILURE_KINDS.has(failure.kind) ? failure.kind : 'other'

  const onDismiss = () => finish({ storedId, handledKey })

  return jsx('div', {
    className: rowClass,
    children: jsx(Tip, {
      label: t(`failure.${kind}Hint`),
      children: jsxs('div', {
        role: 'status',
        className: cn(
          'flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-3 py-1',
          'text-[0.8125rem] text-(--ui-text-tertiary)'
        ),
        children: [
          jsx(Codicon, { name: 'warning', className: 'shrink-0 text-[0.75rem] opacity-70' }),
          jsx('span', { className: 'truncate', children: t(`failure.${kind}`) }),
          jsx('button', {
            type: 'button',
            'aria-label': t('dismiss'),
            className: closeClass,
            onClick: onDismiss,
            children: jsx(Codicon, { name: 'close', className: 'text-[0.625rem]' })
          })
        ]
      })
    })
  })
}

function SuggestionStrip() {
  const storedId = useValue(host.state.focusedStoredSessionId)
  const busy = useValue(host.state.busy)
  const handled = useValue($handled)
  visible = null

  // Per session, never global: another chat working (or switching screens)
  // must not hide this chat's suggestion.
  if (storedId && busy) busySeenAt.set(storedId, Date.now())

  useEffect(() => {
    if (!busy) idleSinceMs = Date.now()
  }, [busy])

  const query = useQuery({
    queryKey: ['next-prompt', 'suggestion', storedId],
    queryFn: () => fetchState(storedId),
    enabled: Boolean(pluginCtx && storedId && !busy),
    refetchInterval: () => (Date.now() - idleSinceMs < FAST_WINDOW_MS ? FAST_POLL_MS : SLOW_POLL_MS),
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    retry: false
  })

  useEffect(() => {
    if (query.error && !reportedError) {
      reportedError = true
      host.notifyError(query.error, 'Next Prompt could not reach its backend')
    }
  }, [query.error])

  if (busy || !storedId || !query.data) return null
  if (query.dataUpdatedAt <= (busySeenAt.get(storedId) || 0)) return null

  const { suggestion, error: failure } = query.data
  const mine = item => item && (!item.session_id || item.session_id === storedId)

  if (mine(suggestion) && suggestion.text) {
    const handledKey = `${storedId}:suggestion:${suggestion.timestamp}`
    if (handled === handledKey) return null
    visible = { storedId, suggestion, handledKey }
    const options = optionsOf(suggestion)
    if (options.length > 1) return jsx(SuggestionChoices, { storedId, suggestion, handledKey, options })
    return jsx(SuggestionPill, { storedId, suggestion, handledKey })
  }

  if (mine(failure)) {
    const handledKey = `${storedId}:failure:${failure.timestamp}`
    if (handled === handledKey) return null
    return jsx(FailureNote, { storedId, failure, handledKey })
  }

  return null
}

// ── plugin export ────────────────────────────────────────────────────────

export default {
  id: ID,
  name: 'Next Prompt',
  defaultEnabled: false, // opt-in in Settings → Plugins

  register(ctx) {
    pluginCtx = ctx

    ctx.i18n.register({
      en: {
        tip: 'Click to put this follow-up in the composer · ⌘/Ctrl-click to send it now',
        tipChoice: 'Click to add this option to the composer; add more to combine them · ⌘/Ctrl-click to send it now',
        dismiss: 'Dismiss suggestion',
        toggleTab: 'Next Prompt: toggle Tab cycling',
        useLabel: 'Next Prompt: use suggestion',
        dismissLabel: 'Next Prompt: dismiss suggestion',
        generateLabel: 'Next Prompt: generate suggestion',
        nothingToUse: 'No follow-up suggestion in this chat right now',
        nothingToGenerate: 'No recent turn available to generate a suggestion',
        generateUnavailable: 'Next Prompt is not running in this backend right now, so it cannot generate a suggestion',
        generateFailed: 'Could not generate a suggestion',
        copied: 'Suggestion copied — paste it into the composer',
        copyFailed: 'Could not copy the suggestion',
        failure: {
          auth: 'Next Prompt: the model rejected its credentials',
          authHint:
            'Check the provider login (hermes auth list), or fully quit and reopen Hermes Desktop. You can also point auxiliary.next_prompt at another provider in config.yaml.',
          unavailable: "Next Prompt: its model's provider is not available",
          unavailableHint:
            'Usually a subscription limit or a missing login. Add a backup under auxiliary.next_prompt.fallback_chain in config.yaml (see the plugin README).',
          rate_limit: 'Next Prompt: the provider is rate-limiting requests',
          rate_limitHint: 'It tries again after your next message.',
          timeout: 'Next Prompt: the model took too long',
          timeoutHint: 'It tries again after your next message.',
          other: 'Next Prompt could not generate a suggestion',
          otherHint: 'Details are in the Hermes logs (hermes logs --level WARNING).'
        }
      },
      es: {
        tip: 'Clic para ponerlo en el compositor · ⌘/Ctrl-clic para enviarlo ya',
        tipChoice: 'Clic para sumar esta opción al compositor; suma varias para combinarlas · ⌘/Ctrl-clic para enviarla ya',
        dismiss: 'Descartar sugerencia',
        toggleTab: 'Next Prompt: activar o desactivar el ciclo con Tab',
        useLabel: 'Next Prompt: usar sugerencia',
        dismissLabel: 'Next Prompt: descartar sugerencia',
        generateLabel: 'Next Prompt: generar sugerencia',
        nothingToUse: 'No hay sugerencia de seguimiento en este chat ahora',
        nothingToGenerate: 'No hay un turno reciente para generar una sugerencia',
        generateUnavailable: 'Next Prompt no está corriendo ahora en este backend, así que no puede generar una sugerencia',
        generateFailed: 'No se pudo generar una sugerencia',
        copied: 'Sugerencia copiada — pégala en el compositor',
        copyFailed: 'No se pudo copiar la sugerencia',
        failure: {
          auth: 'Next Prompt: el modelo rechazó sus credenciales',
          authHint:
            'Revisa el login del proveedor (hermes auth list) o cierra Hermes Desktop por completo, también desde la bandeja, y vuelve a abrirlo. También puedes apuntar auxiliary.next_prompt a otro proveedor en config.yaml.',
          unavailable: 'Next Prompt: el proveedor de su modelo no está disponible',
          unavailableHint:
            'Suele ser un límite de la suscripción o un login que falta. Agrega un respaldo en auxiliary.next_prompt.fallback_chain en config.yaml (ver el README del plugin).',
          rate_limit: 'Next Prompt: el proveedor está limitando las peticiones',
          rate_limitHint: 'Lo intentará de nuevo tras tu próximo mensaje.',
          timeout: 'Next Prompt: el modelo tardó demasiado',
          timeoutHint: 'Lo intentará de nuevo tras tu próximo mensaje.',
          other: 'Next Prompt no pudo generar una sugerencia',
          otherHint: 'Los detalles están en los logs de Hermes (hermes logs --level WARNING).'
        }
      }
    })

    ctx.register({
      id: 'suggestion-strip',
      area: 'composer.underside',
      order: 100,
      render: () => jsx(SuggestionStrip, {})
    })

    const t = key => ctx.i18n.t(key)
    // Older hosts keep the existing pills and keyboard shortcut.
    if (COMPOSER_AREAS?.tabSuggestions) {
      let enabled = ctx.storage.get('tabCycle', false) === true
      ctx.register({
        id: 'tab-cycle',
        area: COMPOSER_AREAS.tabSuggestions,
        data: {
          resolve() {
            const entry = enabled && current()
            const sessionId = host.state.focusedSessionId.get()
            if (!entry || !sessionId) return null
            return { sessionId, key: entry.handledKey, options: optionsOf(entry.suggestion) }
          }
        }
      })
      ctx.register({
        id: 'toggle-tab',
        area: PALETTE_AREA,
        data: {
          id: 'next-prompt.toggle-tab',
          label: t('toggleTab'),
          detail: () => enabled ? '✓' : '',
          run() {
            enabled = !enabled
            ctx.storage.set('tabCycle', enabled)
          }
        }
      })
    }
    ctx.registerMany([
      {
        id: 'use-keybind',
        area: KEYBINDS_AREA,
        data: {
          id: 'next-prompt.use',
          label: t('useLabel'),
          category: 'composer',
          defaults: [USE_COMBO],
          run: useVisibleSuggestion
        }
      },
      {
        id: 'use-command',
        area: PALETTE_AREA,
        data: {
          id: 'next-prompt.use',
          label: t('useLabel'),
          action: 'next-prompt.use',
          keywords: ['next prompt', 'suggestion', 'follow-up', 'sugerencia'],
          detail: () => {
            const entry = current()
            return entry ? optionsOf(entry.suggestion)[nextOption(entry)] : t('nothingToUse')
          },
          run: useVisibleSuggestion
        }
      },
      {
        id: 'dismiss-command',
        area: PALETTE_AREA,
        data: {
          id: 'next-prompt.dismiss',
          label: t('dismissLabel'),
          keywords: ['next prompt', 'suggestion', 'dismiss', 'descartar'],
          run: dismissVisibleSuggestion
        }
      },
      {
        id: 'generate-command',
        area: PALETTE_AREA,
        data: {
          id: 'next-prompt.generate',
          label: t('generateLabel'),
          keywords: ['next prompt', 'suggestion', 'generate', 'regenerate', 'generar'],
          run: generateVisibleSuggestion
        }
      }
    ])

    ctx.onDispose(() => {
      pluginCtx = null
      visible = null
      $added.set({})
      reportedError = false
    })
  }
}
