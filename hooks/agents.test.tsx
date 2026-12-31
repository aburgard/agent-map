import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const PROPS = { title: 'Agent map', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as const
const PANE = { plugin: 'agent-map', component: 'Pane', requestId: 'agent-map', props: PROPS } as const
const SURFACES = ['terminal', 'desktop'] as const

const agent = (more: Record<string, unknown>) => ({
  id: 'a1',
  description: 'Guard batch delivery',
  label: 'Guard batch delivery',
  type: 'developer',
  status: 'running',
  taskStatus: 'running',
  kind: 'local_agent',
  startTime: 1000,
  tokenCount: 0,
  tokenSamples: [],
  cwd: '/',
  hasRow: true,
  ...more,
})

// The engine beneath the plugin. `world.list` is what $.agent.list() answers; a change to it shows at the next run().
function engine(on: On, list: unknown[], { isClockMocked = false } = {}) {
  const world = { list, opened: 0 }
  on('command.register', () => ({ value: { command: 'agent-map' } }))
  on('ui.open', () => {
    world.opened += 1
    return { value: { isPlaced: true } }
  })
  if (!isClockMocked) on('clock.now', () => ({ value: 5000 }))
  on('agent.list', () => ({ value: world.list as never }))
  return world
}
const run = ($: Engine) => $.command.run({ command: 'agent-map', args: '' } as never)

test('a working agent: counts, context, model, cost and what it is doing, under the map', async ($, on) => {
  engine(on, [
    agent({ label: 'Reading the\nbuilder', tokenCount: 42000, contextWindowSize: 200000, model: 'claude-opus-4-8', effort: 'high', cost: { usd: 0.5 } }),
  ])
  await run($)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    for (const text of [/1 working/, /developer/, /Guard batch delivery/, /Now: Reading the builder/, /^opus 4\.8$/, /high effort/, /^\$0\.50 estimated$/, /4s/]) {
      expect(await ui.find({ type: 'Text', text })).toBeDefined()
    }
    expect(JSON.stringify(await ui.drawn())).toMatch(/42k of 200k \(21%\)/)
    expect(await ui.find({ key: 'view:a1' })).toBeDefined()
    await ui.unmount()
  }
})

test('the pane reads map, then agents, then the list', async ($, on) => {
  engine(on, [agent({})])
  on('tool.call', () => ({ result: {} }))
  await run($)
  await $.tool.call({ tool: 'Read', file_path: '/a/b/content.py' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const drawn = JSON.stringify(await ui.drawn())
  const [map, agents, list] = ['"Svg"', 'Guard batch delivery', 'b/content.py'].map(x => drawn.lastIndexOf(x))
  expect(map).toBeGreaterThan(-1)
  expect(agents).toBeGreaterThan(map!)
  expect(list).toBeGreaterThan(agents!)
})

test('with agents shown the list keeps 8 rows, without them 16', async ($, on) => {
  const world = engine(on, [])
  on('tool.call', () => ({ result: {} }))
  for (let i = 0; i < 30; i++) await $.tool.call({ tool: i % 2 ? 'Read' : 'Bash', file_path: `/a/${i}.py`, command: 'make', description: `step ${i}` } as never)

  const rows = async () => {
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const found = (await ui.findAll({ type: 'Text', text: /^[·●✕◆] (Files|Shell)/ })).length
    await ui.unmount()
    return found
  }
  expect(await rows()).toBe(16)
  world.list = [agent({})]
  await run($)
  expect(await rows()).toBe(8)
})

test('with no agents the pane is the map alone', async ($, on) => {
  engine(on, [])
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /working|Finished/ })).toBeUndefined()
})

test('an idle agent is alive, not finished', async ($, on) => {
  engine(on, [agent({ status: 'idle', type: 'teammate' })])
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^1 idle$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^0 working$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /◌ Idle/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Finished$/ })).toBeUndefined()
})

test('a failed agent is a compact finished row that expands', async ($, on) => {
  const world = engine(on, [agent({ tokenCount: 900 })])
  await run($)
  world.list = [agent({ status: 'failed', tokenCount: 900 })]
  await run($)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /✗ Failed/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^1 failed$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /900 tokens/ })).toBeUndefined()
    await ui.press({ key: 'toggle:a1' })
    expect(await ui.find({ type: 'Text', text: /900 tokens/ })).toBeDefined()
    expect(await ui.find({ key: 'view:a1' })).toBeDefined()
    await ui.press({ key: 'toggle:a1' })
    await ui.unmount()
  }
})

test('a child is listed under its parent and indented', async ($, on) => {
  engine(on, [agent({ id: 'c', type: 'tester', description: 'child task', parentId: 'p' }), agent({ id: 'p', type: 'coordinator', description: 'parent task' })])
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const tasks = (await ui.findAll({ type: 'Text', text: /^(child|parent) task$/ })).map(t => t.text)
  expect(tasks).toEqual(['parent task', 'child task'])
  expect(JSON.stringify(await ui.drawn())).toMatch(/"paddingLeft":2/)
})

test('a finished child of a live agent is not indented under another row', async ($, on) => {
  const world = engine(on, [agent({ id: 'p', type: 'coordinator' }), agent({ id: 'c', parentId: 'p' })])
  await run($)
  world.list = [agent({ id: 'p', type: 'coordinator' }), agent({ id: 'c', parentId: 'p', status: 'completed' })]
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /developer \(under / })).toBeDefined()
  expect(JSON.stringify(await ui.drawn())).not.toMatch(/"paddingLeft":2/)
})

test('with many live agents the model and doing lines wait under Details', async ($, on) => {
  engine(on, ['a', 'b', 'c'].map(id => agent({ id, model: 'claude-opus-4-8' })))
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^opus 4\.8$/ })).toBeUndefined()
  await ui.press({ key: 'toggle:a' })
  expect(await ui.find({ type: 'Text', text: /^opus 4\.8$/ })).toBeDefined()
})

test('missing optional fields draw nothing in their place', async ($, on) => {
  engine(on, [agent({ label: undefined, startTime: undefined, tokenCount: 0 })])
  await run($)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /developer/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /undefined|NaN|Now:|estimated|tokens|Context/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a report is kept to 300 characters in the session state alone, shown when expanded, and passed on untouched', async ($, on) => {
  const world = engine(on, [agent({ id: 'p', type: 'coordinator' }), agent({ parentId: 'p' })])
  const stored: unknown[] = []
  on('store.set', ((_: unknown, e: unknown, next: (e: unknown) => unknown) => (stored.push(e), next(e))) as never)
  on('agent.report', (_, e) => ({ text: e.text }))
  await run($)

  const text = `DONE ${'x'.repeat(400)}`
  const result = await $.agent.report({ agentId: 'a1', parentAgentId: 'p', subagentType: 'developer', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text } as never)
  expect(result).toEqual({ text })
  expect(JSON.stringify(stored)).not.toContain('DONE')

  // It left the list before the list saw it finish: the report says how it ended.
  world.list = [agent({ id: 'p', type: 'coordinator' })]
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /✓ Completed/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /DONE/ })).toBeUndefined()
  await ui.press({ key: 'toggle:a1' })
  expect(await ui.find({ type: 'Text', text: /Report from developer to coordinator/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /DONE/ }))?.text).toHaveLength(300)
})

test('a message between agents is kept and passed on untouched', async ($, on) => {
  engine(on, [agent({ name: 'dev' })])
  on('session.send', () => ({ isDelivered: true }))
  await run($)

  expect(await $.session.send({ to: 'dev', text: 'Please rerun the gate' } as never)).toEqual({ isDelivered: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'toggle:a1' })
  expect(await ui.find({ type: 'Text', text: /Message from main to developer/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Please rerun the gate/ })).toBeDefined()
})

test('a refused transcript says why', async ($, on) => {
  engine(on, [agent({})])
  on('ui.view', () => ({ value: { deny: 'no view here' } }))
  await run($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'view:a1' })
  expect(await ui.find({ type: 'Text', text: /Transcript not shown: no view here/ })).toBeDefined()
})

test('a fault in the agent list never breaks a spawn or a report', async ($, on) => {
  on('agent.list', () => {
    throw new Error('list broke')
  })
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'z' }))
  on('agent.report', (_, e) => ({ text: e.text }))

  expect(await $.agent.spawn({ prompt: 'go', description: 'go', subagentType: 'developer' } as never)).toMatchObject({ agentId: 'z' })
  expect(await $.agent.report({ agentId: 'z', subagentType: 'developer', status: 'completed', text: 'ok' } as never)).toEqual({ text: 'ok' })
})

test('a session start opens the pane and the timer picks up new agents', async ($, on) => {
  const clock = mock.clock(on, { now: 5000 })
  const world = engine(on, [], { isClockMocked: true })
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(world.opened).toBe(1)

  world.list = [agent({})]
  await clock.advance(2000)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Guard batch delivery/ })).toBeDefined()
})

test('the list is written only when it changes, or every ten seconds while an agent runs', async ($, on) => {
  const clock = mock.clock(on, { now: 5000 })
  engine(on, [agent({})], { isClockMocked: true })
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let writes = 0
  on('state.set', ((_: unknown, e: { key?: string; ref?: { key?: string } }, next: (e: unknown) => unknown) => {
    if (JSON.stringify(e).includes('"agents"')) writes += 1
    return next(e)
  }) as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(8000)
  expect(writes).toBe(1)
  await clock.advance(4000)
  expect(writes).toBe(2)
})

test('a populated pane draws on every surface', async ($, on) => {
  const world = engine(on, [agent({ tokenCount: 42000, contextWindowSize: 200000 }), agent({ id: 'b', type: 'tester' })])
  await run($)
  world.list = [agent({ tokenCount: 42000, contextWindowSize: 200000 }), agent({ id: 'b', type: 'tester', status: 'completed' })]
  await run($)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Guard batch delivery/ })).toBeDefined()
    expect(await ui.find({ key: 'toggle:b' })).toBeDefined()
    await ui.unmount()
  }
})
