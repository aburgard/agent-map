// The agents working on this session's task: kept in the session's state and drawn inside the map's pane.
// Report and message text lives in `$.state` alone: never in `$.store`, a file, a log or a label of the map.
// Every read and write of these atoms is made here, so that the engine can list them.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, RenderElement, RenderInputOf, RenderSurface, ThemeKey } from 'claude-code'

import type { AgentList, AgentRow, Handoff, Refusal } from '../types'
import { quietly } from './board'
import { shortModel } from './map'
import type { Setup } from './map'

/** An idle agent is between turns, not finished. */
const ALIVE = ['pending', 'running', 'waiting', 'idle']
const FINISHED_KEPT = 30
const FINISHED_SHOWN = 4
/** With more live agents than this a card keeps to its task and context bar; the rest is under Details. */
const ROOMY = 2
const HANDOFFS_KEPT = 60
const PREVIEW = 300
/** While only the clock moves, the list is written this often, so elapsed times do not stand still. */
const TICK_MS = 10_000

const LOOK: Record<string, { glyph: string; color: ThemeKey }> = {
  pending: { glyph: '○', color: 'subtle' },
  running: { glyph: '●', color: 'ide' },
  waiting: { glyph: '◔', color: 'warning' },
  idle: { glyph: '◌', color: 'subtle' },
  completed: { glyph: '✓', color: 'success' },
  failed: { glyph: '✗', color: 'error' },
  killed: { glyph: '■', color: 'inactive' },
  ended: { glyph: '□', color: 'inactive' },
}
const lookOf = (status: string) => LOOK[status] ?? LOOK.ended!

const agentList = atom({ plugin: 'agent-map', key: 'agents' } as const, { rows: [], at: 0 } as AgentList, { shape: 'agents-1' })
const handoffs = atom({ plugin: 'agent-map', key: 'handoffs' } as const, [] as Handoff[], { shape: 'handoffs-1' })
const opened = atom({ plugin: 'agent-map', key: 'openAgents' } as const, [] as string[], { shape: 'open-1' })
const refusal = atom({ plugin: 'agent-map', key: 'refusal' } as const, null as Refusal | null, { shape: 'refusal-1' })

const flat = (text: unknown): string => String(text ?? '').replace(/\s+/g, ' ').trim()

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

function count(n: number): string {
  return n < 1000 ? `${n}` : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`
}

const money = (usd: number) => `$${usd.toFixed(2)}`
const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** The rows in parent-then-children order, each with how deep it sits under the others shown with it. */
function nest(rows: AgentRow[], all: AgentRow[]): { row: AgentRow; depth: number }[] {
  const byId = new Map(all.map(row => [row.id, row]))
  const shown = new Set(rows.map(row => row.id))
  const ancestors = (row: AgentRow): AgentRow[] => {
    const found: AgentRow[] = []
    const seen = new Set([row.id])
    let at = row.parentId
    while (at !== undefined && !seen.has(at)) {
      seen.add(at)
      const parent = byId.get(at)
      if (!parent) break
      found.push(parent)
      at = parent.parentId
    }
    return found
  }
  const under = new Map<string | undefined, AgentRow[]>()
  for (const row of rows) {
    const key = ancestors(row).find(a => shown.has(a.id))?.id
    under.set(key, [...(under.get(key) ?? []), row])
  }
  const out: { row: AgentRow; depth: number }[] = []
  const walk = (key: string | undefined) => {
    for (const row of under.get(key) ?? []) {
      out.push({ row, depth: ancestors(row).filter(a => shown.has(a.id)).length })
      walk(row.id)
    }
  }
  walk(undefined)
  return out
}

const percentOf = (row: AgentRow): number | undefined =>
  row.window && row.tokens ? Math.min(100, Math.round((row.tokens / row.window) * 100)) : undefined

/** Reads the engine's agents into the list. Called on a timer and after each agent event; never throws. */
export async function refreshAgents($: EngineInterface): Promise<void> {
  await quietly(async () => {
    const list = await $.agent.list()
    const now = await $.clock.now()
    const old = await read($, agentList)
    const reports = await read($, handoffs)
    const known = new Map(old.rows.map(row => [row.id, row]))
    const order = [...old.rows.map(row => row.id), ...list.filter(a => !known.has(a.id)).map(a => a.id)]
    const listed = new Map(list.map(a => [a.id, a]))

    const rows: AgentRow[] = order.map(id => {
      const was = known.get(id)
      const live = listed.get(id)
      if (!live) {
        // Gone from the list: its report, if one came by, says how it ended.
        const row = was!
        if (!ALIVE.includes(row.status) && row.status !== 'ended') return row
        const outcome = reports.filter(h => h.from === id && h.outcome).pop()?.outcome
        const status = outcome === 'stopped' ? 'killed' : (outcome ?? 'ended')
        return { ...row, status, endedAt: row.endedAt ?? now }
      }
      const alive = ALIVE.includes(live.status)
      const stopped = !alive && was !== undefined && ALIVE.includes(was.status)
      const task = flat(live.description)
      const doing = flat(live.label)
      return {
        id,
        type: live.type,
        task,
        status: live.status,
        name: live.name,
        teammateId: live.teammateId,
        doing: doing && doing !== task ? doing.slice(0, 160) : undefined,
        parentId: live.parentId,
        startedAt: live.startTime ?? was?.startedAt ?? now,
        endedAt: alive ? undefined : stopped ? now : was?.endedAt,
        tokens: live.tokenCount || undefined,
        window: live.contextWindowSize,
        model: live.model,
        effort: live.effort === undefined ? undefined : String(live.effort),
        usd: live.cost?.usd,
      }
    })

    // Only finished agents the engine no longer lists, or more of them than are kept, are let go.
    const finished = rows.filter(row => !ALIVE.includes(row.status))
    const kept = new Set(finished.slice(-FINISHED_KEPT).map(row => row.id))
    const next = rows.filter(row => ALIVE.includes(row.status) || listed.has(row.id) || kept.has(row.id))

    // Each write redraws the map as well, so nothing is written while nothing changed.
    const changed = JSON.stringify(next) !== JSON.stringify(old.rows)
    const ticked = now - old.at >= TICK_MS && next.some(row => ALIVE.includes(row.status) && row.status !== 'idle')
    if (changed || ticked) await update($, agentList, () => ({ rows: next, at: now }))
  })
}

export async function remember($: EngineInterface, handoff: Handoff): Promise<void> {
  await quietly(() =>
    update($, handoffs, all => [...all, { ...handoff, text: flat(handoff.text).slice(0, PREVIEW) }].slice(-HANDOFFS_KEPT)),
  )
}

type PaneInput = { [P in RenderSurface]: RenderInputOf<'Pane', P> }[RenderSurface]

/** The agents' part of the pane; `undefined` while there is no agent to show, so the pane is the map alone. */
export async function drawAgents($: EngineInterface, e: PaneInput, setup: Setup, now: number): Promise<RenderElement | undefined> {
  const stored = await quietly(() => read($, agentList))
  const rows = stored?.rows ?? []
  if (rows.length === 0) return undefined
  const passed = (await quietly(() => read($, handoffs))) ?? []
  const expanded = (await quietly(() => read($, opened))) ?? []
  const refused = await quietly(() => read($, refusal))
  const { Box, Text, Button, Progress } = $.ui.resolve(e)
  const size = setup.textSize
  const isWidget = e.props.placement === 'widget'

  const alive = rows.filter(row => ALIVE.includes(row.status))
  const finished = rows.filter(row => !ALIVE.includes(row.status))
  const recent = [...finished].sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt)).slice(0, FINISHED_SHOWN)
  const isRoomy = alive.length <= ROOMY

  const of = (status: string) => rows.filter(row => row.status === status).length
  const counts = [
    `${of('running') + of('pending')} working`,
    of('waiting') > 0 && `${of('waiting')} waiting`,
    of('idle') > 0 && `${of('idle')} idle`,
    of('failed') > 0 && `${of('failed')} failed`,
    finished.length - of('failed') > 0 && `${finished.length - of('failed')} finished`,
  ].filter((part): part is string => Boolean(part))
  const priced = rows.filter(row => row.usd !== undefined)
  if (priced.length > 0) counts.push(`${money(priced.reduce((sum, row) => sum + row.usd!, 0))} estimated`)

  const who = (address: string) => {
    if (address === 'main') return 'main'
    const row = rows.find(r => r.id === address || r.name === address || r.teammateId === address)
    return row ? row.type : address
  }
  const handoffsOf = (row: AgentRow) => {
    const mine = [row.id, row.name, row.teammateId].filter(Boolean)
    return passed.filter(h => mine.includes(h.from) || mine.includes(h.to)).slice(-3)
  }

  const toggle = (id: string) => () =>
    quietly(() => update($, opened, all => (all.includes(id) ? all.filter(x => x !== id) : [...all, id].slice(-40))))

  const view = (id: string) => async () => {
    let text: string | undefined
    try {
      text = (await $.ui.view({ agentId: id })).deny
    } catch (failure) {
      text = failure instanceof Error ? failure.message : String(failure)
    }
    await quietly(() => update($, refusal, () => (text === undefined ? null : { id, text })))
  }

  const bar = (row: AgentRow) => {
    const percent = percentOf(row)
    if (percent === undefined) return undefined
    return (
      <Progress
        label="Context"
        value={row.tokens}
        max={row.window}
        valueText={`${count(row.tokens!)} of ${count(row.window!)} (${percent}%)`}
        color={percent >= 95 ? 'error' : percent >= 80 ? 'warning' : 'ide'}
      />
    )
  }
  // What it is doing now, and what it runs on.
  const more = (row: AgentRow) => {
    const parts = [
      row.model && shortModel(row.model),
      row.effort && `${row.effort} effort`,
      row.window === undefined && row.tokens !== undefined && `${count(row.tokens)} tokens`,
      row.usd !== undefined && `${money(row.usd)} estimated`,
    ].filter((part): part is string => Boolean(part))
    return (
      <Box flexDirection="column">
        {row.doing !== undefined && (
          <Text size={size} dimColor wrap="truncate-end" maxLines={1}>
            Now: {row.doing}
          </Text>
        )}
        {parts.length > 0 && (
          <Box flexDirection="row" flexWrap="wrap" gap={2}>
            {parts.map(part => (
              <Text size={size} dimColor tabular>
                {part}
              </Text>
            ))}
          </Box>
        )}
      </Box>
    )
  }

  const passedOn = (row: AgentRow) =>
    handoffsOf(row).map(item => (
      <Box flexDirection="column">
        <Text size={size} color="subtle">
          {capital(item.kind)} from {who(item.from)} to {who(item.to)}
        </Text>
        <Text size={size} wrap="wrap" maxLines={6}>
          {item.text || '(no text)'}
        </Text>
      </Box>
    ))

  const viewButton = (row: AgentRow) => <Button key={`view:${row.id}`} label="Transcript" onPress={view(row.id)} />
  const status = (row: AgentRow) => (
    <Text size={size} color={lookOf(row.status).color}>
      {lookOf(row.status).glyph} {capital(row.status)}
    </Text>
  )
  const parentElsewhere = (row: AgentRow, isFinished: boolean) => {
    const parent = rows.find(r => r.id === row.parentId)
    return parent && ALIVE.includes(parent.status) === isFinished ? ` (under ${parent.type})` : ''
  }
  const refusedLine = (row: AgentRow) =>
    refused?.id === row.id && (
      <Text size={size} color="warning">
        Transcript not shown: {refused.text}
      </Text>
    )

  const liveCard = ({ row, depth }: { row: AgentRow; depth: number }) => {
    const isOpen = expanded.includes(row.id)
    const hasDetails = !isRoomy || handoffsOf(row).length > 0
    return (
      <Box key={row.id} flexDirection="column" paddingLeft={depth * 2}>
        <Box flexDirection="row" justifyContent="space-between" gap={1}>
          <Box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
            {status(row)}
            <Text size={size} bold wrap="truncate-end">
              {row.type}
              {parentElsewhere(row, false)}
            </Text>
            <Text size={size} dimColor tabular>
              {age(now - row.startedAt)}
            </Text>
          </Box>
          {!isWidget && (
            <Box flexDirection="row" gap={1} flexShrink={0}>
              {hasDetails && <Button key={`toggle:${row.id}`} label={isOpen ? 'Hide' : 'Details'} onPress={toggle(row.id)} />}
              {viewButton(row)}
            </Box>
          )}
        </Box>
        <Text size={size} wrap={isOpen ? 'wrap' : 'truncate-end'} maxLines={isOpen ? 4 : 1}>
          {row.task}
        </Text>
        {bar(row)}
        {(isRoomy || isOpen) && more(row)}
        {isOpen && passedOn(row)}
        {refusedLine(row)}
      </Box>
    )
  }

  // One line, the whole of it the button that opens the row.
  const finishedRow = ({ row, depth }: { row: AgentRow; depth: number }) => {
    const isOpen = expanded.includes(row.id)
    const took = row.endedAt === undefined ? '' : age(row.endedAt - row.startedAt)
    const name = `${row.type}${parentElsewhere(row, true)}: ${row.task}`
    const room = Math.max(10, e.props.bodyColumns - row.status.length - took.length - depth * 2 - 4)
    const line = [
      status(row),
      <Text size={size} dimColor>
        {' '}
        {name.length > room ? `${name.slice(0, room - 1)}\u2026` : name}
      </Text>,
      <Text size={size} dimColor tabular>
        {took && ` ${took}`}
      </Text>,
    ]
    return (
      <Box key={row.id} flexDirection="column" paddingLeft={depth * 2}>
        {isWidget ? (
          <Box flexDirection="row">{line}</Box>
        ) : (
          <Button key={`toggle:${row.id}`} plain onPress={toggle(row.id)}>
            {line}
          </Button>
        )}
        {isOpen && (
          <Box flexDirection="column">
            <Text size={size} wrap="wrap">
              {row.task}
            </Text>
            {bar(row)}
            {more(row)}
            {passedOn(row)}
          </Box>
        )}
        {refusedLine(row)}
        {isOpen && !isWidget && (
          <Box flexDirection="row" justifyContent="flex-end">
            {viewButton(row)}
          </Box>
        )}
      </Box>
    )
  }

  return (
    <Box key="agents" flexDirection="column" gap={1}>
      <Box flexDirection="row" flexWrap="wrap" gap={2}>
        {counts.map(part => (
          <Text size={size} tabular>
            {part}
          </Text>
        ))}
      </Box>
      {nest(alive, rows).map(liveCard)}
      {recent.length > 0 && (
        <Box flexDirection="column">
          <Text size={size} dimColor>
            Finished
          </Text>
          {nest(recent, rows).map(finishedRow)}
        </Box>
      )}
    </Box>
  )
}
