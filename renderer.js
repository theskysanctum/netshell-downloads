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

function jobRow(job, index, count) {
  const item = document.createElement('li')
  item.className = 'job'

  const name = document.createElement('div')
  name.className = 'name'
  name.textContent = job.name
  name.title = job.source

  const size = document.createElement('div')
  size.className = 'detail'
  size.textContent =
    job.status === 'complete'
      ? `${formatBytes(job.bytesTotal)} · saved${job.target ? ` as ${job.target}` : ''}`
      : job.status === 'error'
        ? (job.error ?? 'error')
        : `${formatBytes(job.bytesDone)} of ${formatBytes(job.bytesTotal)}${job.speed > 0 ? ` · ${formatBytes(job.speed)}/s` : ''}`

  const badge = document.createElement('span')
  badge.className = `badge ${job.status}`
  badge.textContent = job.status === 'complete' ? 'saved' : job.kind

  const actions = document.createElement('div')
  actions.className = 'row-actions'

  if (job.status === 'complete') {
    const reveal = document.createElement('button')
    reveal.className = 'ghost'
    reveal.textContent = 'Show'
    reveal.title = 'Open the folder with this file selected'
    reveal.addEventListener('click', async () => {
      state = await api.reveal(job.id)
      render()
    })
    actions.append(reveal)
  }

  const remove = document.createElement('button')
  remove.className = 'ghost'
  remove.textContent = job.status === 'complete' ? 'Forget' : 'Remove'
  remove.addEventListener('click', async () => {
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
  actions.append(remove)

  const track = document.createElement('div')
  track.className = 'bar-track'
  const fill = document.createElement('div')
  fill.className = 'bar-fill'
  const fraction = job.bytesTotal > 0 ? Math.min(job.bytesDone / job.bytesTotal, 1) : job.status === 'complete' ? 1 : 0
  fill.style.width = `${Math.round(fraction * 100)}%`
  if (job.status === 'error') fill.classList.add('bad')
  track.append(fill)

  // Pausing, queue order and a cap for this one download, kept together so the row stays one line.
  const controls = document.createElement('div')
  controls.className = 'controls'

  if (job.status === 'active' || job.status === 'waiting' || job.status === 'paused') {
    const hold = document.createElement('button')
    hold.className = 'ghost'
    hold.textContent = job.status === 'paused' ? 'Resume' : 'Pause'
    hold.addEventListener('click', async () => {
      hold.disabled = true
      try {
        state = await api.pause(job.id, job.status !== 'paused')
        render()
      } catch (error) {
        log(error.message, 'bad')
        hold.disabled = false
      }
    })
    controls.append(hold)
  }

  for (const [direction, glyph, title] of [['up', '↑', 'Move up the queue'], ['down', '↓', 'Move down the queue']]) {
    const button = document.createElement('button')
    button.className = 'ghost'
    button.textContent = glyph
    button.title = title
    button.disabled = direction === 'up' ? index === 0 : index === count - 1
    button.addEventListener('click', async () => {
      button.disabled = true
      state = await api.move(job.id, direction)
      render()
    })
    controls.append(button)
  }

  const limit = document.createElement('select')
  limit.className = 'limit'
  limit.title = 'Speed limit for this download'
  for (const step of SPEED_STEPS) {
    const option = document.createElement('option')
    option.value = String(step * 1024 * 1024)
    option.textContent = step === 0 ? 'No speed limit' : `${step} MB/s`
    option.selected = Number(job.speedLimit || 0) === step * 1024 * 1024
    limit.append(option)
  }
  limit.disabled = job.status === 'complete' || job.status === 'error'
  limit.addEventListener('change', async () => {
    state = await api.limit(job.id, Number(limit.value))
    render()
    log(`${job.name}: ${limit.value === '0' ? 'no speed limit' : `${formatBytes(Number(limit.value))}/s`}.`)
  })
  controls.append(limit)

  item.append(name, badge, size, actions, controls, track)
  return item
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

  elements.jobs.replaceChildren()
  if (jobs.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'hint'
    empty.textContent = capture.on ? 'Nothing yet. Copy a link and it appears here.' : 'Nothing queued yet.'
    elements.jobs.append(empty)
  }
  jobs.forEach((job, index) => elements.jobs.append(jobRow(job, index, jobs.length)))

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
