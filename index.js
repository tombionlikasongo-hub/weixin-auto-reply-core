import { createHash } from 'node:crypto'

// The local sequence remains stable if an ID arrives later.
export function messageFingerprint(message) {
  if (!message || typeof message !== 'object') return ''
  const sequence = String(message.sortSequence ?? '').trim()
  if (/^[1-9]\d*$/.test(sequence)) return `seq:${sequence}`
  const id = String(message.id ?? '').trim()
  if (id) return `id:${id}`
  const material = [
    message.timestamp ?? message.at, message.direction, message.type ?? 'text',
    String(message.text ?? '').trim(),
  ]
  return 'fallback:' + createHash('sha256').update(JSON.stringify(material)).digest('hex')
}

// The first observation fixes a canonical key. A later observation carrying
// both aliases can connect either one to the same pending draft.
function identify(aliases, message, index) {
  const { direction, sortSequence } = message
  const id = message.id?.trim()
  const key = messageFingerprint(message)
  const names = [direction + ':' + key]
  if (sortSequence && id) names.push(direction + ':id:' + id)

  const matches = names.map(name => aliases.get(name)).filter(Boolean)
  const known = matches[0]
  if (known) {
    const consistent = matches.every(record => record === known)
      && (!id || !known.id || id === known.id)
      && (!sortSequence || !known.sortSequence || sortSequence === known.sortSequence)
    requireField(consistent, `events[${index}] (conflicting message identifiers)`)
  }
  const record = known ?? { key }
  record.id ??= id
  record.sortSequence ??= sortSequence
  for (const name of names) aliases.set(name, record)
  return { key: record.key, duplicate: Boolean(known) }
}

function isOlderMessage(candidate, current) {
  if (!current) return false
  if (candidate.timestamp !== current.timestamp) return candidate.timestamp < current.timestamp
  if (candidate.sortSequence && current.sortSequence) {
    return BigInt(candidate.sortSequence) < BigInt(current.sortSequence)
  }
  return false
}

function createSessionCursor(message) {
  return {
    timestamp: message.timestamp,
    sortSequence: message.sortSequence,
    fingerprint: messageFingerprint(message),
    direction: message.direction,
  }
}

function replyMatchesLatest(cursor, incomingKey) {
  return cursor?.direction === 'incoming' && cursor.fingerprint === incomingKey
}

function isSelectedAutoReplySession(selection, session) {
  const lowered = session.toLowerCase()
  if (lowered.startsWith('gh_') ||
      ['brandsessionholder', 'brandservicesessionholder', 'newsapp'].includes(lowered)) return false
  return selection.has(session)
}

// Accept only a complete, unambiguous greeting. Never quote user text in a draft.
function greetingDraft(text) {
  const value = text.trim()
  if (/^你好[!！。]?$/u.test(value)) return '你好！'
  if (/^(hi|hello)[!.]?$/i.test(value)) return 'Hello!'
  return null
}

function requireField(test, field) {
  if (!test) throw new TypeError(`Invalid ${field}`)
}

function seconds(value, field) {
  requireField(Number.isSafeInteger(value) && value >= 0, field)
  return value
}

function validAlias(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value)
}

function readEvent(event, index, previousTime) {
  const path = `events[${index}]`
  requireField(event && typeof event === 'object' && !Array.isArray(event), path)
  const { at, session, timestamp = at, direction, sortSequence, id, type = 'text',
    text = '', read = false } = event
  seconds(at, path + '.at')
  seconds(timestamp, path + '.timestamp')
  requireField(at >= previousTime, path + '.at (events must be ordered)')
  requireField(timestamp <= at, path + '.timestamp (cannot be in the future)')
  requireField(validAlias(session), path + '.session')
  requireField(direction === 'incoming' || direction === 'outgoing', path + '.direction')
  requireField(typeof read === 'boolean', path + '.read')
  requireField(typeof text === 'string', path + '.text')
  requireField(typeof type === 'string' && type.length > 0, path + '.type')
  if (sortSequence !== undefined) {
    requireField(typeof sortSequence === 'string' && /^[1-9]\d{0,63}$/.test(sortSequence),
      path + '.sortSequence (use a positive decimal string)')
  }
  if (id !== undefined) requireField(typeof id === 'string' && id.trim(), path + '.id')
  return { at, session, timestamp, direction, sortSequence, id, type, text, read }
}

/**
 * Replay one finite trace. Each input gets exactly one terminal decision.
 * All events at a deadline are considered before a draft can be emitted.
 */
export function planReplies(input) {
  requireField(input && typeof input === 'object' && !Array.isArray(input), 'input')
  const { selected = [], delaySeconds = 3, maxAgeSeconds = 1800, events } = input
  requireField(Array.isArray(selected) && selected.every(validAlias), 'selected')
  requireField(Array.isArray(events), 'events')
  seconds(delaySeconds, 'delaySeconds')
  seconds(maxAgeSeconds, 'maxAgeSeconds')

  const allow = new Set(selected)
  const sessions = new Map()
  const timers = []
  const decisions = []
  let nextTimer = 0
  let clock = 0

  function report(row, at, action, reason, draft) {
    const item = { event: row.event, session: row.session, at, action, reason }
    if (draft) item.draft = draft
    decisions.push(item)
  }

  // Fixed delay and ordered input make deadlines monotonic. A cancelled
  // timer never removes a newer pending draft from the same session.
  function flushBefore(time) {
    while (nextTimer < timers.length && timers[nextTimer].due < time) {
      const job = timers[nextTimer++]
      const state = sessions.get(job.session)
      if (state.pending !== job) continue
      state.pending = null
      if (!replyMatchesLatest(state.cursor, job.key)) {
        report(job, job.due, 'skip', 'superseded')
      } else if (job.due - job.timestamp > maxAgeSeconds) {
        report(job, job.due, 'skip', 'expired')
      } else {
        report(job, job.due, 'draft', 'greeting', job.draft)
      }
    }
  }

  for (let i = 0; i < events.length; i++) {
    const message = readEvent(events[i], i, clock)
    const { at, session, timestamp, direction, read } = message
    flushBefore(at)
    clock = at
    const row = { event: i, session }
    if (!isSelectedAutoReplySession(allow, session)) {
      report(row, at, 'skip', 'not-selected')
      continue
    }

    if (!sessions.has(session)) sessions.set(session, { aliases: new Map(), cursor: null, pending: null })
    const state = sessions.get(session)
    const { key, duplicate } = identify(state.aliases, message, i)
    if (duplicate) {
      if (state.cursor?.direction === direction && state.cursor.fingerprint === key) {
        state.cursor.sortSequence ??= message.sortSequence
      }
      if (direction === 'incoming' && read && state.pending?.key === key) {
        report(state.pending, at, 'skip', 'read')
        state.pending = null
      }
      report(row, at, 'skip', 'duplicate')
      continue
    }
    if (isOlderMessage(message, state.cursor)) {
      report(row, at, 'skip', 'out-of-order')
      continue
    }

    if (state.pending) {
      report(state.pending, at, 'skip', direction === 'outgoing' ? 'answered' : 'superseded')
      state.pending = null
    }
    state.cursor = createSessionCursor(message)
    if (direction === 'outgoing') {
      report(row, at, 'skip', 'outgoing')
    } else if (read) {
      report(row, at, 'skip', 'read')
    } else if (at - timestamp > maxAgeSeconds) {
      report(row, at, 'skip', 'expired')
    } else {
      const draft = message.type === 'text' && greetingDraft(message.text)
      if (!draft) {
        report(row, at, 'review', 'human-needed')
        continue
      }
      const due = seconds(at + delaySeconds, 'draft deadline')
      state.pending = { ...row, due, timestamp, draft, key }
      timers.push(state.pending)
    }
  }
  flushBefore(Infinity)
  return decisions
}
