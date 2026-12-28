'use strict'

const { nip19, getPublicKey, finalizeEvent, utils } = NostrTools
const $ = id => document.getElementById(id)
const STORE_NSEC = 'hram.nsec'
const STORE_NRV = 'hram.nrv'

let secretKey = null
let pubkey = null
let hiddenRelay = null // { pubkey, relays }
let list = emptyList()

// `tags` and `content` are those of the kind 3 event. They are kept whole, so relay
// hints, petnames and anything else in there survive editing.
function emptyList() {
  return { tags: [], content: '', createdAt: 0, synced: false, dirty: false }
}

const isFollow = tag => tag[0] === 'p' && typeof tag[1] === 'string' && utils.isHex32(tag[1])

function setStatus(text, type = '') {
  $('status').textContent = text
  $('status').className = type
}

function render() {
  $('login-form').hidden = !!secretKey
  $('account').hidden = !secretKey
  $('npub').textContent = pubkey ? nip19.npubEncode(pubkey) : ''

  $('relay-info').hidden = !hiddenRelay
  $('relay-pubkey').textContent = hiddenRelay?.pubkey ?? ''
  $('relay-urls').textContent = hiddenRelay?.relays.join(', ') ?? ''

  $('follows').hidden = !(secretKey && hiddenRelay)
  const follows = new Map() // pubkey -> petname
  for (const tag of list.tags) if (isFollow(tag) && !follows.has(tag[1])) follows.set(tag[1], tag[3])
  $('list').replaceChildren(...[...follows].map(([key, petname]) => {
    const item = document.createElement('li')
    const label = document.createElement('span')
    const button = document.createElement('button')
    const npub = nip19.npubEncode(key)
    label.className = 'key'
    label.textContent = petname ? `${petname} – ${npub}` : npub
    button.type = 'button'
    button.textContent = 'Remove'
    button.setAttribute('aria-label', `Remove ${petname || npub}`)
    button.onclick = () => {
      list.tags = list.tags.filter(tag => !(tag[0] === 'p' && tag[1] === key))
      list.dirty = true
      render()
    }
    item.append(label, button)
    return item
  }))
  $('list-info').textContent = [
    `${follows.size} followed`,
    list.createdAt ? `version of ${new Date(list.createdAt * 1000).toLocaleString()}`
      : list.synced ? 'no list on the hidden relay yet' : 'not synced',
    list.dirty && 'unsaved changes',
  ].filter(Boolean).join(' · ')
}

// Runs a relay operation with the whole UI locked, so nothing changes underneath it.
async function busy(text, operation) {
  $('ui').disabled = true
  setStatus(text)
  try {
    setStatus(await operation(), 'ok')
  } catch (error) {
    setStatus(error.message, 'error')
  } finally {
    $('ui').disabled = false
    render()
  }
}

const mayDiscard = () => !list.dirty || confirm('Discard the unsaved changes to the follow list?')

function sync() {
  if (!secretKey || !hiddenRelay) return
  return busy('Syncing…', async () => {
    let events
    try {
      events = await requestEvents(secretKey, hiddenRelay, [{ kinds: [3], authors: [pubkey], limit: 1 }])
    } catch (error) {
      throw new Error(`Sync failed – ${error.message}`)
    }
    // Newest first; for equal timestamps the lowest id wins (NIP-01).
    const [latest] = events
      .filter(event => event.kind === 3 && event.pubkey === pubkey)
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
    list = emptyList()
    list.synced = true
    if (!latest) return 'Synced. The hidden relay has no follow list for this npub.'
    Object.assign(list, { tags: latest.tags, content: latest.content, createdAt: latest.created_at })
    return 'Synced.'
  })
}

function save() {
  if (!list.synced && !confirm('The current list was not loaded from the hidden relay. ' +
    'Saving replaces whatever is stored there. Save anyway?')) return
  return busy('Saving…', async () => {
    const event = finalizeEvent({
      kind: 3,
      // Must be newer than the version it replaces, even if this clock runs behind.
      created_at: Math.max(now(), list.createdAt + 1),
      tags: list.tags,
      content: list.content,
    }, secretKey)
    try {
      await publishEvent(secretKey, hiddenRelay, event)
    } catch (error) {
      throw new Error(`Save not confirmed – ${error.message}`)
    }
    Object.assign(list, { createdAt: event.created_at, synced: true, dirty: false })
    return 'Saved on the hidden relay.'
  })
}

function login(nsec) {
  const decoded = nip19.decode(nsec)
  if (decoded.type !== 'nsec') throw new Error(`expected an nsec, got ${decoded.type}`)
  pubkey = getPublicKey(decoded.data)
  secretKey = decoded.data
}

// npub (or hex public key) -> hex public key
function parsePubkey(text) {
  if (utils.isHex32(text.toLowerCase())) return text.toLowerCase()
  const decoded = nip19.decode(text.replace(/^nostr:/, ''))
  if (decoded.type !== 'npub') throw new Error(`expected an npub, got ${decoded.type}`)
  return decoded.data
}

$('login-form').onsubmit = e => {
  e.preventDefault()
  const nsec = $('nsec').value.trim()
  try {
    login(nsec)
    localStorage.setItem(STORE_NSEC, nsec)
  } catch (error) {
    return setStatus(`Login failed – ${error.message}`, 'error')
  } finally {
    $('nsec').value = ''
    render()
  }
  setStatus('Logged in.', 'ok')
  sync()
}

$('logout').onclick = () => {
  if (!mayDiscard()) return
  localStorage.removeItem(STORE_NSEC)
  secretKey = pubkey = null
  list = emptyList()
  setStatus('Logged out.')
  render()
}

$('relay-form').onsubmit = e => {
  e.preventDefault()
  const nrv = $('nrv').value.trim().replace(/^nostr:/, '')
  let decoded
  try {
    decoded = decodeNrv(nrv)
  } catch (error) {
    return setStatus(`Invalid hidden relay address – ${error.message}`, 'error')
  }
  if (!mayDiscard()) return
  localStorage.setItem(STORE_NRV, nrv)
  hiddenRelay = decoded
  list = emptyList()
  setStatus('Hidden relay stored.', 'ok')
  render()
  sync()
}

$('add-form').onsubmit = e => {
  e.preventDefault()
  let key
  try {
    key = parsePubkey($('add').value.trim())
  } catch (error) {
    return setStatus(`Invalid npub – ${error.message}`, 'error')
  }
  $('add').value = ''
  if (list.tags.some(tag => tag[0] === 'p' && tag[1] === key)) return setStatus('Already in the list.')
  list.tags = [...list.tags, ['p', key]]
  list.dirty = true
  setStatus('Added. Press Save to send the list to the hidden relay.')
  render()
}

$('sync').onclick = () => { if (mayDiscard()) sync() }
$('save').onclick = save
window.onbeforeunload = e => { if (list.dirty) e.preventDefault() }

// Restore the stored login and configuration.
try {
  const nsec = localStorage.getItem(STORE_NSEC)
  const nrv = localStorage.getItem(STORE_NRV)
  if (nsec) login(nsec)
  if (nrv) {
    $('nrv').value = nrv
    hiddenRelay = decodeNrv(nrv)
  }
} catch (error) {
  setStatus(`Could not restore the stored settings – ${error.message}`, 'error')
}
render()
sync()
