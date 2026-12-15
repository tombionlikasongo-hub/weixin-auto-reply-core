import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { messageFingerprint, planReplies } from '../index.js'

const incoming = (at, extra = {}) => ({
  at, session: 'blue', direction: 'incoming', text: '你好', ...extra,
})
const replay = (events, options) => planReplies({ selected: ['blue'], events, ...options })
const reasons = rows => rows.map(x => x.reason)

test('base policy is opt-in and excludes reserved aliases even if selected', () => {
  const selected = ['GH_service', 'brandSessionHolder', 'newsapp', 'brandServiceSessionHolder']
  const events = [...selected, 'other'].map(session => incoming(1, { session }))
  assert.deepEqual(reasons(planReplies({ events, selected })), events.map(() => 'not-selected'))
  assert.deepEqual(reasons(planReplies({ events: [incoming(1)] })), ['not-selected'])
})

test('exact greetings only, free text and non-text require review', () => {
  const events = ['你好！', '  HI. ', 'hello!', '你好？', '你好，帮个忙', 'hi there', '']
    .map((text, i) => incoming(10 * i, { text }))
  events.push(incoming(80, { type: 'image' }))
  const rows = replay(events)
  assert.deepEqual(rows.filter(r => r.draft).map(r => r.draft), ['你好！', 'Hello!', 'Hello!'])
  assert.equal(rows.filter(r => r.action === 'review').length, 5)
})

test('pending greetings for different sessions survive identical IDs and different clocks', () => {
  const rows = replay([
    incoming(1, { id: 'a' }), incoming(1, { id: 'a', session: 'green' }),
    incoming(2, { id: 'b' }),
  ], { selected: ['blue', 'green'] })
  assert.deepEqual(rows.map(x => [x.event, x.at, x.reason]), [
    [0, 2, 'superseded'], [1, 4, 'greeting'], [2, 5, 'greeting'],
  ])
})

test('the newest incoming message cancels an older draft even when review is needed', () => {
  assert.deepEqual(reasons(replay([incoming(1), incoming(4, { text: 'Help?' })])),
    ['superseded', 'human-needed'])
})

test('manual reply at deadline wins even when the client reuses the ID', () => {
  const rows = replay([incoming(1, { id: 'q' }), incoming(4, { id: 'q', direction: 'outgoing' })])
  assert.deepEqual(reasons(rows), ['answered', 'outgoing'])
  assert.equal(rows.some(x => x.draft), false)
})

test('a late manual response cannot erase an already emitted draft', () => {
  const rows = replay([incoming(1), incoming(5, { direction: 'outgoing' })])
  assert.deepEqual(reasons(rows), ['greeting', 'outgoing'])
  assert.equal(rows[0].at, 4)
})

test('same second events are processed before a zero-delay draft', () => {
  const rows = replay([incoming(7), incoming(7, { direction: 'outgoing' })], { delaySeconds: 0 })
  assert.deepEqual(reasons(rows), ['answered', 'outgoing'])
})

test('expired on arrival or while waiting, including the inclusive age boundary', () => {
  const rows = replay([incoming(11, { timestamp: 0 }), incoming(18, { timestamp: 10 }),
    incoming(25, { timestamp: 18 })], { maxAgeSeconds: 10 })
  assert.deepEqual(rows.map(x => [x.at, x.reason]), [[11, 'expired'], [21, 'expired'], [28, 'greeting']])
})

test('an initially read message and a read receipt on a pending message suppress drafts', () => {
  const rows = replay([incoming(1, { read: true }), incoming(2, { id: 'a' }),
    incoming(3, { id: 'a', read: true })])
  assert.deepEqual(reasons(rows), ['read', 'read', 'duplicate'])
})

test('same local sequence deduplicates before and after ID assignment', () => {
  const first = incoming(1, { sortSequence: '9007199254740993' })
  const second = { ...first, id: 'assigned', at: 3 }
  assert.equal(messageFingerprint(first), messageFingerprint(second))
  assert.deepEqual(reasons(replay([first, second, { ...second, at: 10 }])),
    ['duplicate', 'greeting', 'duplicate'])
})

test('older timestamps and lower 64-bit sequences do not replace a pending draft', () => {
  const rows = replay([incoming(10, { sortSequence: '9007199254740993' }),
    incoming(11, { timestamp: 10, sortSequence: '9007199254740992' }),
    incoming(11, { timestamp: 9, direction: 'outgoing' })])
  assert.deepEqual(reasons(rows), ['out-of-order', 'out-of-order', 'greeting'])
})

test('fallback hashes use the full text and decisions omit input text and identifiers', () => {
  const prefix = 'x'.repeat(200)
  const one = incoming(5, { text: prefix + 'a' })
  const two = incoming(5, { text: prefix + 'b' })
  assert.notEqual(messageFingerprint(one), messageFingerprint(two))
  assert.equal(messageFingerprint(one).includes(prefix), false)
  const rows = replay([one, two, one, incoming(8, { id: 'unique-fake-id' })])
  assert.deepEqual(reasons(rows), ['human-needed', 'human-needed', 'duplicate', 'greeting'])
  assert.doesNotMatch(JSON.stringify(rows), /unique-fake-id|x{20}/)
})

test('rejects malformed events before returning decisions', () => {
  for (const change of [{ session: '' }, { session: 'a b' }, { id: '' }, { direction: 'other' },
    { type: 0 }, { text: null }, { at: -1 }, { timestamp: 11 }, { read: 1 },
    { sortSequence: 100 }, { sortSequence: '0' }, { sortSequence: '1e20' }]) {
    assert.throws(() => replay([incoming(10, change)]), /events\[0\]/)
  }
  assert.throws(() => replay([incoming(2), incoming(1)]), /must be ordered/)
  assert.throws(() => replay([incoming(Number.MAX_SAFE_INTEGER)]), /deadline/)
  assert.throws(() => replay([], { selected: [null] }), /selected/)
  assert.throws(() => replay([], { delaySeconds: -1 }), /delaySeconds/)
  assert.throws(() => replay([], { maxAgeSeconds: 0.5 }), /maxAgeSeconds/)
  assert.deepEqual(replay([]), [])
})

test('one deterministic terminal decision per event across a burst of sessions', () => {
  const selected = Array.from({ length: 17 }, (_, i) => 'room_' + i)
  const events = Array.from({ length: 1000 }, (_, i) =>
    incoming(Math.floor(i / 10), { id: String(i), session: selected[i % selected.length] }))
  const rows = replay(events, { selected })
  assert.deepEqual(rows, replay(events, { selected }))
  assert.equal(rows.length, events.length)
  assert.equal(new Set(rows.map(r => r.event)).size, events.length)
  assert.equal(rows.filter(r => r.action === 'draft').length, selected.length)
  assert.ok(rows.every((r, i) => !i || r.at >= rows[i - 1].at))
})

const cwd = fileURLToPath(new URL('..', import.meta.url))
const cli = (args, input) => spawnSync(process.execPath, ['cli.js', ...args], {
  cwd, encoding: 'utf8', input,
})

test('CLI file, stdin and library provide identical results', () => {
  const fixture = readFileSync(new URL('../examples/trace.json', import.meta.url), 'utf8')
  const file = cli(['examples/trace.json'])
  const stdin = cli(['-'], fixture)
  assert.equal(file.status, 0)
  assert.equal(stdin.status, 0)
  assert.equal(file.stdout, stdin.stdout)
  assert.deepEqual(JSON.parse(file.stdout), planReplies(JSON.parse(fixture)))
})

test('CLI failures are non-zero and never echo invalid input', () => {
  for (const invalid of ['{"text":"synthetic_sample"', '{"events":[{"at":"synthetic_sample"}]}']) {
    const result = cli(['-'], invalid)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /synthetic_sample/)
  }
})

test('an ID followed by its sequence cannot emit a second draft', () => {
  const first = incoming(1, { id: 'a', text: 'Hi!' })
  const replayed = incoming(9, { id: 'a', text: 'Hi!', timestamp: 1, sortSequence: '2' })
  assert.deepEqual(reasons(replay([first, replayed, incoming(10, { sortSequence: '2' })])),
    ['greeting', 'duplicate', 'duplicate'])
})

test('either alias cancels the same draft after an overlapping event', () => {
  const id = { id: 'a' }
  const seq = { sortSequence: '7' }
  for (const [one, other] of [[id, seq], [seq, id]]) {
    const rows = replay([incoming(1, one), incoming(2, { ...id, ...seq }),
      incoming(4, { ...other, read: true })])
    assert.deepEqual(reasons(rows), ['duplicate', 'read', 'duplicate'])
  }
})

test('a late sequence advances the tie breaker without resetting the deadline', () => {
  const rows = replay([incoming(1, { id: 'a' }),
    incoming(2, { timestamp: 1, id: 'a', sortSequence: '7' }),
    incoming(3, { timestamp: 1, id: 'b', sortSequence: '6' })])
  assert.deepEqual(reasons(rows), ['duplicate', 'out-of-order', 'greeting'])
  assert.equal(rows[2].at, 4)
})

test('rejects alias conflicts instead of merging separate messages', () => {
  const one = incoming(1, { id: 'a', sortSequence: '7' })
  for (const [id, sortSequence] of [['b', '7'], ['a', '8']]) {
    assert.throws(() => replay([one, incoming(2, { id, sortSequence })]), /conflicting/)
  }
  assert.throws(() => replay([incoming(1, { id: 'a' }), incoming(2, { sortSequence: '7' }),
    incoming(3, { id: 'a', sortSequence: '7' })]), /conflicting/)
})
