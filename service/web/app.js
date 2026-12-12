'use strict'

const $ = (sel) => document.querySelector(sel)
const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props)
  for (const child of [].concat(children)) {
    if (child != null) node.append(child)
  }
  return node
}

const api = async (path, options) => {
  const res = await fetch(`/api${path}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || body.detail || `HTTP ${res.status}`)
  return body
}

// ---- tabs ------------------------------------------------------------------

for (const button of document.querySelectorAll('.tabs button')) {
  button.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.remove('active'))
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'))
    button.classList.add('active')
    $(`#tab-${button.dataset.tab}`).classList.add('active')
    if (button.dataset.tab === 'log') loadLog(true)
    if (button.dataset.tab === 'overrides') loadOverrides()
  })
}

// ---- status ----------------------------------------------------------------

const renderStatus = (s) => {
  const worker = s.worker || {}
  const llm = worker.llm || {}
  const parts = []

  parts.push(`${s.db.posts} posts`)
  parts.push(`${s.db.hidden}/${s.db.judged} hidden`)
  if (s.db.pending) parts.push(`${s.db.pending} queued`)
  if (s.db.overflow_passed) parts.push(`${s.db.overflow_passed} passed unjudged`)
  if (s.db.errored) parts.push(`${s.db.errored} failed`)

  const workerOk = worker.ok === true
  parts.push(`feed ${s.feed.windowHours}h`)
  parts.push(`reclassify ${s.feed.reclassifyWindowHours}h`)
  const cache = s.worker?.media_cache
  if (cache?.bytes) parts.push(`cache ${(cache.bytes / 1e6).toFixed(0)}MB`)

  // The GPU being free between runs is the point of the whole arrangement, so say
  // so plainly rather than leaving it to be inferred from latency figures.
  const model = worker.model || {}
  let modelText = ''
  let modelClass = 'good'
  if (workerOk) {
    if (model.last_run?.aborted) {
      modelText = `last run aborted: ${model.last_run.aborted}`
      modelClass = 'bad'
    } else if (model.running) {
      modelText = `classifying now (${model.trigger || 'run'})`
    } else if (model.resident) {
      modelText = model.unload_after_batch ? 'model resident' : 'model held (unload disabled)'
      modelClass = ''
    } else {
      const last = model.last_run
      modelText = `GPU free · every ${model.interval_minutes}m`
      if (last?.at && last.posts) {
        modelText += ` · last ${new Date(last.at).toLocaleTimeString()} (${last.posts} posts)`
      }
    }
  }

  const status = el('span', {}, [
    parts.join(' · '),
    ' · ',
    el('span', {
      className: workerOk ? 'good' : 'bad',
      textContent: workerOk
        ? `worker up (${llm.model || '?'}${worker.p50_latency_ms ? `, ${worker.p50_latency_ms}ms` : ''})`
        : `worker down — feed unfiltered after ${Math.round(s.feed.graceSeconds / 60)}m`,
    }),
    ...(modelText ? [' · ', el('span', { className: modelClass, textContent: modelText })] : []),
  ])

  if (workerOk && llm.model_available === false) {
    // model_available reflects whether the model is *pulled*, not whether it is
    // resident — which now differs by design, so the wording has to be precise.
    status.append(
      ' · ',
      el('span', { className: 'bad', textContent: `model ${llm.model} not installed` }),
    )
  }

  $('#status').replaceChildren(status)

  const feedLabel = $('#feed-window-label')
  if (feedLabel) {
    feedLabel.textContent = s.feed.windowHours > 0 ? `${s.feed.windowHours}h` : 'no limit'
  }
  const reclassifyLabel = $('#reclassify-window-label')
  if (reclassifyLabel) reclassifyLabel.textContent = `${s.feed.reclassifyWindowHours}h`
}

const loadStatus = async () => {
  try {
    renderStatus(await api('/status'))
  } catch (err) {
    $('#status').replaceChildren(el('span', { className: 'bad', textContent: String(err) }))
  }
}

// ---- criteria --------------------------------------------------------------

const renderCriteria = (criteria) => {
  if (!criteria.length) {
    $('#criteria-list').replaceChildren(
      el('div', { className: 'empty', textContent: 'No criteria yet — the feed is a plain mirror of your timeline.' }),
    )
    return
  }

  const cards = criteria.map((c) => {
    const question = el('input', { type: 'text', value: c.question })
    const threshold = el('input', {
      type: 'number', min: '0', max: '1', step: '0.05', value: String(c.threshold),
    })
    const enabled = el('input', { type: 'checkbox', checked: !!c.enabled })

    const save = async () => {
      await api(`/criteria/${c.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          question: question.value,
          threshold: Number(threshold.value),
          enabled: enabled.checked,
        }),
      })
      loadStatus()
    }

    question.addEventListener('change', save)
    threshold.addEventListener('change', save)
    enabled.addEventListener('change', save)

    const remove = el('button', { className: 'secondary', textContent: 'Delete' })
    remove.addEventListener('click', async () => {
      if (!confirm(`Delete “${c.question}”?`)) return
      await api(`/criteria/${c.id}`, { method: 'DELETE' })
      loadCriteria()
    })

    return el('div', { className: 'card' }, [
      el('div', { className: 'criterion' }, [
        el('label', {}, [enabled, 'on']),
        question,
        el('label', {}, ['confidence ≥', threshold]),
        remove,
      ]),
      el('div', { className: 'id', textContent: `id ${c.id}` }),
    ])
  })

  $('#criteria-list').replaceChildren(...cards)
}

const loadCriteria = async () => {
  const { criteria } = await api('/criteria')
  renderCriteria(criteria)
}

$('#new-criterion').addEventListener('submit', async (event) => {
  event.preventDefault()
  const form = event.target
  await api('/criteria', {
    method: 'POST',
    body: JSON.stringify({
      question: form.question.value,
      threshold: Number(form.threshold.value),
    }),
  })
  form.reset()
  form.threshold.value = '0.5'
  loadCriteria()
  loadStatus()
})

// Roughly what one post costs the GPU, measured with the default model on an RTX 3080. Only used
// to warn before a long re-run, so being approximate is fine.
const SECONDS_PER_POST = 1.04

const estimate = (posts) => {
  const seconds = posts * SECONDS_PER_POST
  if (seconds < 90) return `${Math.round(seconds)}s`
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`
  return `${(seconds / 3600).toFixed(1)} h`
}

const requeue = async (scope, button, confirmText) => {
  if (confirmText && !confirm(confirmText)) return
  const buttons = document.querySelectorAll('#tab-criteria .row button')
  buttons.forEach((b) => (b.disabled = true))
  $('#requeue-result').textContent = 'queueing…'
  try {
    const { requeued } = await api(`/requeue?scope=${scope}`, { method: 'POST' })
    $('#requeue-result').textContent = requeued
      ? `${requeued} post(s) queued — roughly ${estimate(requeued)} of classification`
      : 'nothing needed re-classifying'
  } catch (err) {
    $('#requeue-result').textContent = String(err)
  } finally {
    buttons.forEach((b) => (b.disabled = false))
    loadStatus()
  }
}

$('#requeue-feed').addEventListener('click', (e) =>
  requeue(
    'feed',
    e.currentTarget,
    'Re-judge every post the feed can serve under the current criteria?\n\n' +
      'This is the whole feed window, not just recent posts, so it may take a while. ' +
      'The feed keeps serving throughout — posts show their existing verdict until ' +
      'the new one lands.',
  ),
)
$('#requeue-stale').addEventListener('click', (e) => requeue('stale', e.currentTarget))
$('#requeue-errors').addEventListener('click', (e) => requeue('errors', e.currentTarget))
$('#requeue-all').addEventListener('click', (e) =>
  requeue(
    'all',
    e.currentTarget,
    'Re-judge every retained post, ignoring the feed window?\n\n' +
      'This reaches back to the retention limit and can take hours.',
  ),
)

// ---- decision log ----------------------------------------------------------

let logOffset = 0
const LOG_PAGE = 25

const bskyUrl = (uri) => {
  // at://did/app.bsky.feed.post/rkey -> the web client's permalink
  const match = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/(.+)$/.exec(uri || '')
  return match ? `https://bsky.app/profile/${match[1]}/post/${match[2]}` : null
}

/**
 * Classifies one criterion's answer into the four states the data actually has.
 *
 * "matched" and "hid the post" are not the same thing — a match below its
 * threshold changes nothing — and that distinction is the whole point of the log,
 * because a near miss is the case a threshold tweak would flip.
 */
const criterionState = (r) => {
  if (r.answered === false) {
    return { cls: 'r-unknown', tag: 'N/A', title: 'the model did not answer this question' }
  }
  if (r.hit) {
    return {
      cls: 'r-hit',
      tag: 'MATCH',
      title: `matched at ${(r.confidence ?? 0).toFixed(2)}, at or above the ${r.threshold ?? '?'} threshold — this is why the post is hidden`,
    }
  }
  if (r.match) {
    return {
      cls: 'r-near',
      tag: 'NEAR',
      title: `the model said yes at ${(r.confidence ?? 0).toFixed(2)}, below the ${r.threshold ?? '?'} threshold, so it did not hide the post`,
    }
  }
  return { cls: 'r-clear', tag: 'NO', title: 'did not match' }
}

const renderReasons = (perCriterion) => {
  if (!perCriterion) return null
  const items = Object.entries(perCriterion).map(([id, r]) => {
    const state = criterionState(r)
    return el('li', { className: state.cls, title: state.title }, [
      el('span', { className: 'tag', textContent: state.tag }),
      el('span', { className: 'q', textContent: r.question || id }),
      r.answered === false
        ? ' — unanswered'
        : el('span', {
            className: 'conf',
            textContent: ` — ${r.match ? 'yes' : 'no'} (${(r.confidence ?? 0).toFixed(2)}${
              r.threshold !== undefined ? ` vs ${r.threshold}` : ''
            })`,
          }),
      r.reason ? ` — ${r.reason}` : '',
    ])
  })
  return el('ul', { className: 'reasons' }, items)
}

const renderDecision = (d) => {
  const judged = d.hidden !== null && d.hidden !== undefined
  const overridden = d.post_override || d.author_override
  // Inheritance outranks the post's own verdict but not a manual override, which
  // is the same precedence the skeleton query applies.
  const inherited = !overridden && d.inherited_from
  const state = overridden
    ? overridden === 'force_hide' ? 'hide' : 'show'
    : inherited ? 'hide'
    : judged ? (d.hidden ? 'hide' : 'show') : 'pending'

  const cls = state === 'hide' ? 'hidden-post' : state === 'show' ? 'shown-post' : 'pending-post'
  const label = overridden
    ? `${state === 'hide' ? 'HIDDEN' : 'SHOWN'} by ${d.post_override ? 'post' : 'author'} override`
    : inherited
      ? `HIDDEN — ${d.inherited_kind} of a hidden post`
      : d.note === 'context_overflow_pass'
        ? 'shown — too many images to evaluate'
      : judged
        ? (d.hidden ? 'HIDDEN' : 'shown')
        : d.status === 'error' ? 'FAILED — shown after grace period' : 'not yet judged'

  const permalink = bskyUrl(d.uri)
  const images = [
    ...((d.embed?.images) || []),
    ...((d.embed?.quoted?.images) || []),
  ]
  const external = d.embed?.external

  const overrideButton = (action, text) => {
    const b = el('button', { className: 'secondary', textContent: text })
    b.addEventListener('click', async () => {
      await api('/overrides', { method: 'POST', body: JSON.stringify({ post_uri: d.uri, action }) })
      loadLog(true)
    })
    return b
  }

  const muteAuthor = el('button', { className: 'secondary', textContent: `Always hide @${d.author_handle}` })
  muteAuthor.addEventListener('click', async () => {
    await api('/overrides', {
      method: 'POST',
      body: JSON.stringify({ author_did: d.author_did, action: 'force_hide' }),
    })
    loadLog(true)
  })

  return el('div', { className: `card ${cls}` }, [
    el('div', { className: 'meta' }, [
      el('span', { className: `verdict ${state}`, textContent: label }),
      el('span', { textContent: `@${d.author_handle || d.author_did}` }),
      el('span', { textContent: new Date(d.effective_ts).toLocaleString() }),
      d.latency_ms ? el('span', { textContent: `${d.latency_ms}ms` }) : null,
      d.used_vision ? el('span', { textContent: 'vision' }) : null,
      permalink ? el('a', { className: 'link', href: permalink, target: '_blank', textContent: 'open' }) : null,
    ]),
    el('div', { className: 'post-text', textContent: d.text || '(no text)' }),
    external
      ? el('div', { className: 'meta' }, [`🔗 ${external.title || external.uri}`])
      : null,
    images.length
      ? el('div', { className: 'thumbs' }, images.map((i) =>
          el('img', { src: i.url, alt: i.alt || '', loading: 'lazy', title: i.alt || '' })))
      : null,
    inherited
      ? el('div', { className: 'meta' }, [
          el('span', {
            textContent: `↳ inherited from ${d.inherited_from}` +
              (judged && !d.hidden ? ' (judged clean on its own words)' : ''),
          }),
        ])
      : null,
    renderReasons(d.perCriterion),
    d.last_error ? el('pre', { textContent: d.last_error }) : null,
    el('div', { className: 'row' }, [
      overrideButton('force_show', 'Always show this'),
      overrideButton('force_hide', 'Always hide this'),
      muteAuthor,
    ]),
  ])
}

const loadLog = async (reset = false) => {
  if (reset) logOffset = 0
  const filter = $('#log-filter').value
  const { decisions } = await api(
    `/decisions?limit=${LOG_PAGE}&offset=${logOffset}&filter=${filter}`,
  )
  const cards = decisions.map(renderDecision)
  if (reset) {
    $('#log-list').replaceChildren(
      ...(cards.length ? cards : [el('div', { className: 'empty', textContent: 'Nothing here yet.' })]),
    )
  } else {
    $('#log-list').append(...cards)
  }
  logOffset += decisions.length
  $('#log-more').disabled = decisions.length < LOG_PAGE
}

$('#log-filter').addEventListener('change', () => loadLog(true))
$('#log-refresh').addEventListener('click', () => loadLog(true))
$('#log-more').addEventListener('click', () => loadLog(false))

// ---- test bench ------------------------------------------------------------

$('#bench-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const form = event.target
  const button = form.querySelector('button')
  button.disabled = true
  $('#bench-result').replaceChildren(el('div', { className: 'empty', textContent: 'classifying…' }))

  try {
    const result = await api('/testbench', {
      method: 'POST',
      body: JSON.stringify({
        text: form.text.value,
        image_urls: form.image_urls.value.split(',').map((s) => s.trim()).filter(Boolean),
      }),
    })
    $('#bench-result').replaceChildren(
      el('div', { className: `card ${result.hidden ? 'hidden-post' : 'shown-post'}` }, [
        el('div', { className: 'meta' }, [
          el('span', {
            className: `verdict ${result.hidden ? 'hide' : 'show'}`,
            textContent: result.hidden ? 'would be HIDDEN' : 'would be shown',
          }),
          el('span', { textContent: `${result.latency_ms}ms` }),
          el('span', { textContent: result.model }),
          result.used_vision ? el('span', { textContent: 'vision' }) : null,
        ]),
        renderReasons(result.per_criterion),
        el('details', {}, [
          el('summary', { textContent: 'prompt sent to the model' }),
          el('pre', { textContent: result.rendered_prompt }),
        ]),
      ]),
    )
  } catch (err) {
    $('#bench-result').replaceChildren(
      el('div', { className: 'card' }, [el('span', { className: 'verdict hide', textContent: String(err) })]),
    )
  } finally {
    button.disabled = false
  }
})

// ---- overrides -------------------------------------------------------------

const loadOverrides = async () => {
  const { overrides } = await api('/overrides')
  if (!overrides.length) {
    $('#overrides-list').replaceChildren(
      el('div', { className: 'empty', textContent: 'No manual rules.' }),
    )
    return
  }
  $('#overrides-list').replaceChildren(
    ...overrides.map((o) => {
      const remove = el('button', { className: 'secondary', textContent: 'Remove' })
      remove.addEventListener('click', async () => {
        await api(`/overrides/${o.id}`, { method: 'DELETE' })
        loadOverrides()
      })
      return el('div', { className: 'card' }, [
        el('div', { className: 'row' }, [
          el('span', {
            className: `verdict ${o.action === 'force_hide' ? 'hide' : 'show'}`,
            textContent: o.action === 'force_hide' ? 'always hide' : 'always show',
          }),
          el('span', { textContent: o.post_uri || `everything from ${o.author_did}` }),
          remove,
        ]),
      ])
    }),
  )
}

// ---- boot ------------------------------------------------------------------

loadCriteria()
loadStatus()
setInterval(loadStatus, 15_000)
