'use strict'

const api = window.netshellDownloads

const elements = {
  coreLine: document.getElementById('core-line'),
  engineLine: document.getElementById('engine-line'),
  romsRoot: document.getElementById('roms-root'),
  stagingDir: document.getElementById('staging-dir'),
  aria2Path: document.getElementById('aria2-path'),
  source: document.getElementById('source'),
  platform: document.getElementById('platform'),
  add: document.getElementById('add'),
  jobs: document.getElementById('jobs'),
  log: document.getElementById('log'),
  token: document.getElementById('token'),
}

let state = null
let lastEngineNote = null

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

function jobRow(job) {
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
      ? `${formatBytes(job.bytesTotal)} · ${job.routeNote ?? 'complete'}`
      : job.status === 'error'
        ? (job.error ?? 'error')
        : `${formatBytes(job.bytesDone)} of ${formatBytes(job.bytesTotal)}${job.speed > 0 ? ` · ${formatBytes(job.speed)}/s` : ''}`

  const badge = document.createElement('span')
  badge.className = `badge ${job.status}`
  badge.textContent = job.slug === null ? job.kind : job.slug

  const actions = document.createElement('div')
  actions.className = 'row-actions'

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

  item.append(name, badge, size, actions, track)

  // A finished file whose extension alone does not name a platform: offer the candidates rather
  // than guessing, and file it the moment the user picks one.
  if (job.status === 'complete' && !job.routedTo && Array.isArray(job.candidates) && job.candidates.length > 0) {
    const routing = document.createElement('div')
    routing.className = 'routing'

    const select = document.createElement('select')
    for (const slug of job.candidates) {
      const option = document.createElement('option')
      option.value = slug
      option.textContent = slug
      select.append(option)
    }

    const file = document.createElement('button')
    file.className = 'primary'
    file.textContent = 'File as…'
    file.addEventListener('click', async () => {
      file.disabled = true
      try {
        state = await api.route(job.id, select.value)
        render()
        log(`${job.name} filed under ${select.value}.`, 'good')
      } catch (error) {
        log(error.message, 'bad')
      } finally {
        file.disabled = false
      }
    })

    routing.append(select, file)
    item.append(routing)
  }

  return item
}

function render() {
  const { settings, aria2, jobs, platforms, coreVersion } = state

  elements.coreLine.textContent = `Core ${coreVersion} · ${platforms.length} platforms`
  elements.romsRoot.textContent = settings.romsRoot
  elements.stagingDir.textContent = settings.stagingDir
  elements.aria2Path.textContent = aria2.binary ?? 'not found'
  elements.engineLine.textContent = aria2.running
    ? `Engine: aria2 ${aria2.version ?? ''} on port ${settings.rpcPort}`
    : `Engine: stopped${aria2.error ? ` — ${aria2.error}` : ''}`

  if (elements.platform.options.length === 0) {
    const auto = document.createElement('option')
    auto.value = ''
    auto.textContent = 'Auto (by extension)'
    elements.platform.append(auto)

    for (const platform of platforms) {
      const option = document.createElement('option')
      option.value = platform.slug
      option.textContent = `${platform.name} (${platform.slug})`
      elements.platform.append(option)
    }
  }

  elements.add.disabled = false

  elements.jobs.replaceChildren()
  if (jobs.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'hint'
    empty.textContent = 'Nothing queued yet.'
    elements.jobs.append(empty)
  }
  for (const job of jobs) elements.jobs.append(jobRow(job))

  if (aria2.error !== lastEngineNote) {
    if (aria2.error) log(aria2.error, 'bad')
    lastEngineNote = aria2.error
  }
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

document.getElementById('add').addEventListener('click', async (event) => {
  const button = event.currentTarget
  button.disabled = true
  try {
    state = await api.add({ source: elements.source.value, slug: elements.platform.value })
    render()
    // A link that was refused - a Real-Debrid token that does not work, say - still leaves a row, so
    // the row decides what to report. Saying "added" over a failed job would claim a download that
    // never started, and the link stays in the box to be tried again.
    const newest = state.jobs[0]
    if (newest && newest.status === 'error') {
      log(newest.error || 'That link could not be added.', 'bad')
    } else {
      elements.source.value = ''
      log('Added to the queue.')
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
  log(state.settings.realDebridToken ? 'Real-Debrid token saved.' : 'Real-Debrid token cleared.')
})

refresh(() => api.state())
