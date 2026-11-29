'use strict'

const api = window.netshellDownloads

const elements = {
  capture: document.getElementById('capture'),
  captureLine: document.getElementById('capture-line'),
  downloadsDir: document.getElementById('downloads-dir'),
  aria2Path: document.getElementById('aria2-path'),
  source: document.getElementById('source'),
  add: document.getElementById('add'),
  jobs: document.getElementById('jobs'),
  log: document.getElementById('log'),
  token: document.getElementById('token'),
  concurrency: document.getElementById('concurrency'),
  pauseAll: document.getElementById('pause-all'),
  clearFinished: document.getElementById('clear-finished'),
  engineLine: document.getElementById('engine-line'),
}

let state = null
let lastEngineNote = null
let lastCaptureNote = null
// One live row per job. Rows are updated in place rather than rebuilt: the queue is polled every
// second and a half, and rebuilding it would throw the focus away mid-press on a gamepad.
const rows = new Map()

function log(message, tone = 'plain') {
  const item = document.createElement('li')
  item.className = tone
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  item.innerHTML = '<span class="time"></span><span></span>'
  item.firstElementChild.textContent = time
  item.lastElementChild.textContent = message
  elements.log.prepend(item)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

const SPEED_STEPS = [0, 1, 2, 5, 10, 20]

/**
 * One queue row, built once. Its update() rewrites the few values a poll can change, so the buttons
 * inside keep their identity - and their focus - across updates.
 */
function createRow() {
  const item = document.createElement('li')
  item.className = 'job'

  const name = document.createElement('div')
  name.className = 'name'

  const badge = document.createElement('span')
  badge.className = 'badge'

  const detail = document.createElement('div')
  detail.className = 'detail'

  const actions = document.createElement('div')
  actions.className = 'row-actions'

  const reveal = document.createElement('button')
  reveal.className = 'ghost'
  reveal.textContent = 'Show'
  reveal.title = 'Open the folder with this file selected'
  reveal.addEventListener('click', async () => {
    if (job === null) return
    state = await api.reveal(job.id)
    render()
  })

  const remove = document.createElement('button')
  remove.className = 'ghost'
  remove.addEventListener('click', async () => {
    if (job === null) return
    remove.disabled = true
    try {
      state = await api.remove(job.id)
      render()
    } catch (error) {
      log(error.message, 'bad')
    } finally {
      remove.disabled = false
    }
  })

  actions.append(reveal, remove)

  const controls = document.createElement('div')
  controls.className = 'controls'

  const hold = document.createElement('button')
  hold.className = 'ghost'
  hold.addEventListener('click', async () => {
    if (job === null) return
    hold.disabled = true
    try {
      state = await api.pause(job.id, job.status !== 'paused')
      render()
    } catch (error) {
      log(error.message, 'bad')
      hold.disabled = false
    }
  })

  const up = document.createElement('button')
  up.className = 'ghost'
  up.textContent = '↑'
  up.title = 'Move up the queue'
  up.addEventListener('click', async () => {
    if (job === null) return
    state = await api.move(job.id, 'up')
    render()
  })

  const down = document.createElement('button')
  down.className = 'ghost'
  down.textContent = '↓'
  down.title = 'Move down the queue'
  down.addEventListener('click', async () => {
    if (job === null) return
    state = await api.move(job.id, 'down')
    render()
  })

  const limit = document.createElement('select')
  limit.className = 'limit'
  limit.title = 'Speed limit for this download'
  for (const step of SPEED_STEPS) {
    const option = document.createElement('option')
    option.value = String(step * 1024 * 1024)
    option.textContent = step === 0 ? 'No speed limit' : `${step} MB/s`
    limit.append(option)
  }
  limit.addEventListener('change', async () => {
    if (job === null) return
    state = await api.limit(job.id, Number(limit.value))
    render()
    log(`${job.name}: ${limit.value === '0' ? 'no speed limit' : `${formatBytes(Number(limit.value))}/s`}.`)
  })

  controls.append(hold, up, down, limit)

  const track = document.createElement('div')
  track.className = 'bar-track'
  const fill = document.createElement('div')
  fill.className = 'bar-fill'
  track.append(fill)

  item.append(name, badge, detail, actions, controls, track)

  let job = null

  const update = (next, index, count) => {
    job = next

    name.textContent = job.name
    name.title = job.source

    badge.className = `badge ${job.status}`
    badge.textContent = job.status === 'complete' ? 'saved' : job.kind

    detail.textContent =
      job.status === 'complete'
        ? `${formatBytes(job.bytesTotal)} · saved${job.target ? ` as ${job.target}` : ''}`
        : job.status === 'error'
          ? (job.error ?? 'error')
          : `${formatBytes(job.bytesDone)} of ${formatBytes(job.bytesTotal)}${job.speed > 0 ? ` · ${formatBytes(job.speed)}/s` : ''}`

    reveal.hidden = job.status !== 'complete'
    remove.textContent = job.status === 'complete' ? 'Forget' : 'Remove'

    const running = job.status === 'active' || job.status === 'waiting' || job.status === 'paused'
    hold.hidden = !running
    hold.textContent = job.status === 'paused' ? 'Resume' : 'Pause'
    up.disabled = index === 0
    down.disabled = index === count - 1
    limit.disabled = job.status === 'complete' || job.status === 'error'
    limit.value = String(Number(job.speedLimit || 0))

    const fraction = job.bytesTotal > 0 ? Math.min(job.bytesDone / job.bytesTotal, 1) : job.status === 'complete' ? 1 : 0
    fill.style.width = `${Math.round(fraction * 100)}%`
    fill.classList.toggle('bad', job.status === 'error')
  }

  return { item, update }
}

function render() {
  const { settings, aria2, jobs, capture } = state

  elements.downloadsDir.textContent = settings.downloadsDir
  elements.aria2Path.textContent = aria2.binary ?? 'not found'
  elements.engineLine.textContent = aria2.running
    ? `Engine: aria2 ${aria2.version ?? ''} on port ${settings.rpcPort}`
    : `Engine: stopped${aria2.error ? ` — ${aria2.error}` : ''}`

  if (document.activeElement !== elements.capture) elements.capture.checked = capture.on
  elements.captureLine.textContent = capture.on
    ? 'Watching the clipboard: a copied link starts downloading.'
    : 'Clipboard capture is off. Use Add a link below.'

  elements.add.disabled = false

  // The rows are reconciled rather than replaced: an existing row is updated where it stands, and
  // only a job that has gone from the queue takes its row with it.
  const seen = new Set()
  jobs.forEach((job, index) => {
    let row = rows.get(job.id)
    if (row === undefined) {
      row = createRow()
      rows.set(job.id, row)
    }
    row.update(job, index, jobs.length)
    if (elements.jobs.children[index] !== row.item) {
      elements.jobs.insertBefore(row.item, elements.jobs.children[index] ?? null)
    }
    seen.add(job.id)
  })
  for (const [id, row] of rows) {
    if (seen.has(id)) continue
    row.item.remove()
    rows.delete(id)
  }

  const empty = document.getElementById('jobs-empty')
  if (jobs.length === 0) {
    if (empty === null) {
      const item = document.createElement('li')
      item.id = 'jobs-empty'
      item.className = 'hint'
      item.textContent = capture.on ? 'Nothing yet. Copy a link and it appears here.' : 'Nothing queued yet.'
      elements.jobs.append(item)
    }
  } else if (empty !== null) {
    empty.remove()
  }

  if (document.activeElement !== elements.concurrency) elements.concurrency.value = String(settings.maxConcurrent ?? 5)
  const anyPaused = jobs.some((job) => job.status === 'paused')
  elements.pauseAll.textContent = anyPaused ? 'Resume all' : 'Pause all'

  if (aria2.error !== lastEngineNote) {
    if (aria2.error) log(aria2.error, 'bad')
    lastEngineNote = aria2.error
  }

  // A link the watcher could not queue (no aria2, a refused token) says so once, not every poll.
  if (capture.note && capture.note !== lastCaptureNote) log(capture.note, 'bad')
  lastCaptureNote = capture.note
}

async function refresh(action) {
  try {
    state = await action()
    render()
  } catch (error) {
    log(error.message, 'bad')
  }
}

api.onUpdate((next) => {
  state = next
  render()
})

document.getElementById('start-engine').addEventListener('click', async (event) => {
  event.currentTarget.disabled = true
  try {
    state = await api.start()
    render()
    log(state.aria2.running ? `aria2 ${state.aria2.version} running.` : (state.aria2.error ?? 'Engine did not start.'), state.aria2.running ? 'good' : 'bad')
  } catch (error) {
    log(error.message, 'bad')
  } finally {
    event.currentTarget.disabled = false
  }
})

elements.capture.addEventListener('change', async () => {
  state = await api.capture(elements.capture.checked)
  render()
  log(state.capture.on ? 'Clipboard capture on.' : 'Clipboard capture off.')
})

document.getElementById('pick-torrent').addEventListener('click', async () => {
  const result = await api.pick('torrent')
  state = result.state
  render()
  if (result.file !== null) elements.source.value = result.file
})

for (const button of document.querySelectorAll('[data-pick]')) {
  button.addEventListener('click', async () => {
    const result = await api.pick(button.dataset.pick)
    state = result.state
    render()
  })
}

elements.add.addEventListener('click', async (event) => {
  const button = event.currentTarget
  button.disabled = true
  try {
    const result = await api.add({ source: elements.source.value })
    state = result.state
    render()
    // A link that was refused - a Real-Debrid token that does not work, say - leaves the text in the
    // box to be tried again, and says why instead of claiming a download that never started.
    if (result.ok || result.duplicate) {
      elements.source.value = ''
      log(result.ok ? 'Added to the queue.' : 'That link is already in the queue.')
    } else {
      log(result.error || 'That link could not be added.', 'bad')
    }
  } catch (error) {
    log(error.message, 'bad')
  } finally {
    button.disabled = false
  }
})

document.getElementById('token-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  state = await api.setToken(elements.token.value)
  elements.token.value = ''
  log(state.hasToken ? 'Real-Debrid token saved (encrypted by Windows).' : 'Real-Debrid token cleared.')
})

document.getElementById('pause-all').addEventListener('click', async () => {
  const paused = state !== null && state.jobs.some((job) => job.status === 'paused')
  state = await api.pauseAll(!paused)
  render()
  log(paused ? 'Queue resumed.' : 'Queue paused.')
})

document.getElementById('clear-finished').addEventListener('click', async () => {
  state = await api.clearFinished()
  render()
  log('Finished rows cleared. The files stay in the downloads folder.')
})

elements.concurrency.addEventListener('change', async () => {
  state = await api.concurrency(elements.concurrency.value)
  render()
  log(`aria2 will run ${state.settings.maxConcurrent} downloads at once.`)
})

refresh(() => api.state())

// --- Remote control -------------------------------------------------------------------------------
// The window is read from a sofa: arrows and a D-pad move a visible focus from target to target,
// Enter or A presses the focused one, Escape or B lets go of it. Focus is moved by geometry rather
// than tab order, so Down goes to the thing below whatever is focused, not to the next input in the
// markup. Nothing here builds a second focus model: the focused element is still a real button,
// input or select, so Enter and the mouse behave exactly as before.

const FOCUSABLE = 'button, input, select, textarea, [tabindex="0"]'

function focusables() {
  return [...document.querySelectorAll(FOCUSABLE)].filter(
    (element) => !element.disabled && element.type !== 'hidden' && element.getClientRects().length > 0,
  )
}

function focusElement(element) {
  if (!element) return
  const previous = document.querySelector('.tv-focus')
  if (previous !== null) previous.classList.remove('tv-focus')
  element.classList.add('tv-focus')
  element.focus({ preventScroll: true })
  element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
}

/** The nearest focusable in one direction, judged by where its middle sits on screen. */
function moveFocus(dx, dy) {
  const list = focusables()
  if (list.length === 0) return
  const current = document.activeElement
  if (!list.includes(current)) {
    focusElement(list[0])
    return
  }

  const from = current.getBoundingClientRect()
  const cx = from.left + from.width / 2
  const cy = from.top + from.height / 2

  let best = null
  let bestScore = Infinity

  for (const element of list) {
    if (element === current) continue
    const box = element.getBoundingClientRect()
    const ex = box.left + box.width / 2
    const ey = box.top + box.height / 2
    // Only what lies ahead counts; behind the current target is never the next press.
    const ahead = dx !== 0 ? (ex - cx) * dx : (ey - cy) * dy
    if (ahead <= 2) continue
    const across = dx !== 0 ? Math.abs(ey - cy) : Math.abs(ex - cx)
    const score = ahead + across * 2
    if (score < bestScore) {
      bestScore = score
      best = element
    }
  }

  if (best !== null) focusElement(best)
}

function isTextField(element) {
  if (element === null) return false
  if (element.tagName === 'TEXTAREA') return true
  if (element.tagName !== 'INPUT') return false
  return !['checkbox', 'radio', 'button', 'submit'].includes(element.type)
}

window.addEventListener('keydown', (event) => {
  const directions = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }
  const direction = directions[event.key]

  if (direction !== undefined) {
    // A text field keeps its own arrows: left and right are for the caret, not for the layout.
    if (isTextField(document.activeElement) && direction[0] !== 0) return
    event.preventDefault()
    moveFocus(direction[0], direction[1])
    return
  }

  if (event.key === 'Escape') {
    const focused = document.querySelector('.tv-focus')
    if (focused !== null) focused.classList.remove('tv-focus')
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
    const first = elements.jobs.querySelector('button') ?? document.getElementById('capture')
    focusElement(first)
    return
  }

  if (event.key === 'Enter' && document.activeElement && document.activeElement.tagName === 'BODY') {
    event.preventDefault()
    focusElement(focusables()[0])
  }
})

// Gamepads report through the Gamepad API: D-pad 12-15, A is button 0, B is button 1, and the left
// stick repeats the arrows once it is pushed past a dead zone. Edges are tracked so holding a button
// does not race through menus.
const PAD_DIRECTIONS = { 12: [0, -1], 13: [0, 1], 14: [-1, 0], 15: [1, 0] }
const padHeld = new Set()
const stickHeld = { x: 0, y: 0 }

function pollGamepad() {
  const pads = navigator.getGamepads ? navigator.getGamepads() : []
  for (const pad of pads) {
    if (!pad || !pad.connected) continue

    for (const [index, direction] of Object.entries(PAD_DIRECTIONS)) {
      const pressed = Boolean(pad.buttons[Number(index)] && pad.buttons[Number(index)].pressed)
      const key = `${pad.index}:${index}`
      if (pressed && !padHeld.has(key)) {
        padHeld.add(key)
        moveFocus(direction[0], direction[1])
      } else if (!pressed) {
        padHeld.delete(key)
      }
    }

    const pressA = Boolean(pad.buttons[0] && pad.buttons[0].pressed)
    const pressB = Boolean(pad.buttons[1] && pad.buttons[1].pressed)
    if (pressA && !padHeld.has(`${pad.index}:A`)) {
      padHeld.add(`${pad.index}:A`)
      if (document.activeElement && typeof document.activeElement.click === 'function') document.activeElement.click()
    } else if (!pressA) {
      padHeld.delete(`${pad.index}:A`)
    }
    if (pressB && !padHeld.has(`${pad.index}:B`)) {
      padHeld.add(`${pad.index}:B`)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    } else if (!pressB) {
      padHeld.delete(`${pad.index}:B`)
    }

    const axisX = Number(pad.axes[0] || 0)
    const axisY = Number(pad.axes[1] || 0)
    const dead = 0.55
    const horizontal = Math.abs(axisX) > dead ? Math.sign(axisX) : 0
    const vertical = Math.abs(axisY) > dead ? Math.sign(axisY) : 0
    const axisKey = `${horizontal}:${vertical}`
    if (axisKey !== '0:0' && stickHeld.key !== axisKey) {
      stickHeld.key = axisKey
      moveFocus(horizontal, vertical)
    } else if (axisKey === '0:0') {
      stickHeld.key = '0:0'
    }
  }

  setTimeout(pollGamepad, 90)
}

focusElement(elements.jobs.querySelector('button') ?? document.getElementById('capture'))
pollGamepad()

// --- The family accent ---------------------------------------------------------------------------
// One colour, six shades, read from NetShell's Settings → Theme. Polled rather than pushed, because
// this program has no channel back to the shell: cheap, and it picks a change up within a few
// seconds without a restart.

const ACCENT_FALLBACK = '#f2f2f2'

function shadeParts(hex) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''))
  return match ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)] : null
}

function toHex(channels) {
  return '#' + channels.map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('')
}

function mixTo(target, amount) {
  const channels = shadeParts(currentAccent) || [242, 242, 242]
  const towards = target === 'white' ? 255 : 0
  return toHex(channels.map((value) => value + (towards - value) * amount))
}

let currentAccent = ACCENT_FALLBACK

function applyAccent(accent) {
  const channels = shadeParts(accent)
  if (!channels) return
  currentAccent = accent
  const root = document.documentElement.style
  const luminance = (0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]) / 255
  root.setProperty('--accent', accent)
  root.setProperty('--accent-ink', luminance > 0.55 ? '#0a0a0a' : '#f5f5f5')
  root.setProperty('--shade-100', mixTo('white', 0.82))
  root.setProperty('--shade-200', mixTo('white', 0.62))
  root.setProperty('--shade-300', mixTo('white', 0.36))
  root.setProperty('--shade-400', accent)
  root.setProperty('--shade-500', mixTo('black', 0.3))
  root.setProperty('--shade-600', mixTo('black', 0.55))
}

async function syncShellAccent() {
  const bridge = window.netshellDownloads
  if (!bridge || typeof bridge.accent !== 'function') return
  try {
    const accent = await bridge.accent()
    if (accent && accent !== currentAccent) applyAccent(accent)
  } catch {
    // the window keeps the accent it already has
  }
}

syncShellAccent()
setInterval(syncShellAccent, 4000)
