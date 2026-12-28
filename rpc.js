'use strict'
// Client side of the hidden relay NIP: nrv addresses and the request/response RPC.
// https://github.com/paulle0/hidden_relay_nip_rpc/blob/main/hidden_relay_nip_rpc.md

const REQUEST_KIND = 24194
const RESPONSE_KIND = 24195
const CONNECT_TIMEOUT = 7000
const RESPONSE_TIMEOUT = 20000 // restarted by every part of a split response

const now = () => Math.floor(Date.now() / 1000)

function bech32Decode(str) {
  const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
  const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  if (str !== str.toLowerCase() && str !== str.toUpperCase()) throw new Error('mixed upper and lower case')
  str = str.toLowerCase()
  const split = str.lastIndexOf('1')
  if (split < 1 || str.length - split < 7) throw new Error('not a bech32 string')
  const prefix = str.slice(0, split)
  const words = [...str.slice(split + 1)].map(c => ALPHABET.indexOf(c))
  if (words.includes(-1)) throw new Error('invalid character')

  const codes = [...prefix].map(c => c.charCodeAt(0))
  let checksum = 1
  for (const value of [...codes.map(c => c >> 5), 0, ...codes.map(c => c & 31), ...words]) {
    const top = checksum >>> 25
    checksum = ((checksum & 0x1ffffff) << 5) ^ value
    GENERATOR.forEach((g, i) => { if ((top >> i) & 1) checksum ^= g })
  }
  if (checksum !== 1) throw new Error('wrong checksum, the address is mistyped or incomplete')

  const bytes = []
  let buffer = 0, bits = 0
  for (const word of words.slice(0, -6)) {
    buffer = ((buffer << 5) | word) & 0xfff
    bits += 5
    if (bits >= 8) bytes.push((buffer >> (bits -= 8)) & 0xff)
  }
  if (bits >= 5 || buffer & ((1 << bits) - 1)) throw new Error('invalid padding')
  return { prefix, bytes: new Uint8Array(bytes) }
}

// "nrv1..." -> { pubkey, relays }
function decodeNrv(nrv) {
  const { prefix, bytes } = bech32Decode(nrv)
  if (prefix !== 'nrv') throw new Error(`expected an nrv1... address, got ${prefix}1...`)
  const pubkeys = [], relays = new Set()
  for (let i = 0; i < bytes.length;) {
    const type = bytes[i], length = bytes[i + 1], value = bytes.slice(i + 2, i + 2 + length)
    if (length === undefined || value.length < length) throw new Error('truncated data')
    if (type === 0) pubkeys.push(value)
    if (type === 1) relays.add(new TextDecoder().decode(value))
    i += 2 + length
  }
  if (pubkeys.length !== 1 || pubkeys[0].length !== 32) throw new Error('must contain exactly one public key')
  if (!relays.size) throw new Error('contains no rendezvous relay')
  for (const url of relays) if (!/^wss?:\/\//i.test(url)) throw new Error(`invalid relay URL: ${url}`)
  return { pubkey: NostrTools.utils.bytesToHex(pubkeys[0]), relays: [...relays] }
}

// Sends one request over all rendezvous relays and resolves with the array of
// `result` objects (more than one only if the response was split).
function rpc(secretKey, hiddenRelay, method, params) {
  const { finalizeEvent, getPublicKey, nip44, verifyEvent, Relay } = NostrTools
  const conversationKey = nip44.getConversationKey(secretKey, hiddenRelay.pubkey)
  const sign = async template => finalizeEvent(template, secretKey)
  const request = finalizeEvent({
    kind: REQUEST_KIND,
    created_at: now(),
    tags: [['encryption', 'nip44_v2'], ['p', hiddenRelay.pubkey]],
    content: nip44.encrypt(JSON.stringify({ method, params }), conversationKey),
  }, secretKey)
  const filter = {
    kinds: [RESPONSE_KIND],
    authors: [hiddenRelay.pubkey],
    '#p': [getPublicKey(secretKey)],
    '#e': [request.id],
  }

  return new Promise((resolve, reject) => {
    const connections = []
    const failures = new Map() // relay URL -> reason
    const parts = new Map() // seq -> result
    let done = false, timer

    const finish = (settle, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      connections.forEach(relay => relay.close())
      settle(value)
    }
    const restartTimer = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const reasons = [...failures].map(([url, reason]) => `; ${url}: ${reason}`).join('')
        finish(reject, new Error((parts.size
          ? 'only a part of the response arrived'
          : 'the hidden relay did not answer in time') + reasons))
      }, RESPONSE_TIMEOUT)
    }
    const relayFailed = (url, error) => {
      if (done) return
      failures.set(url, error?.message || String(error))
      if (failures.size === hiddenRelay.relays.length) {
        finish(reject, new Error('no rendezvous relay usable: ' +
          [...failures].map(([u, reason]) => `${u}: ${reason}`).join('; ')))
      }
    }

    const onResponse = event => {
      if (done || event.kind !== RESPONSE_KIND || event.pubkey !== hiddenRelay.pubkey ||
          !event.tags.some(t => t[0] === 'e' && t[1] === request.id) || !verifyEvent(event)) return
      try {
        const response = JSON.parse(nip44.decrypt(event.content, conversationKey))
        if (response.error != null) throw new Error(response.error.message || response.error.code || 'unknown error')
        if (response.result == null || response.result_type !== method) throw new Error('unexpected response format')
        const { seq = 0, total = 1 } = response.result
        if (!Number.isInteger(seq) || seq < 0 || seq >= total) throw new Error('invalid seq/total in response')
        parts.set(seq, response.result)
        if (parts.size >= total) finish(resolve, [...parts.keys()].sort((a, b) => a - b).map(k => parts.get(k)))
        else restartTimer()
      } catch (error) {
        finish(reject, new Error(`hidden relay: ${error.message}`))
      }
    }

    // Responses are ephemeral, so subscribe first and publish once the subscription is active.
    const useRelay = async url => {
      const relay = new Relay(url)
      connections.push(relay)
      await relay.connect({ timeout: CONNECT_TIMEOUT })
      if (done) return relay.close()

      const publish = async () => {
        try {
          await relay.publish(request)
        } catch (error) {
          if (!/^auth-required/.test(error.message)) throw error
          await relay.auth(sign)
          await relay.publish(request)
        }
      }
      let published = false
      const subscribe = mayAuth => relay.subscribe([filter], {
        onevent: onResponse,
        oneose: () => {
          if (done || published) return
          published = true
          publish().catch(error => {
            // Some relays never confirm ephemeral events; the response may still come.
            if (!/timed out/.test(error.message)) relayFailed(url, error)
          })
        },
        onclose: reason => {
          if (done) return
          if (mayAuth && /^auth-required/.test(reason)) {
            relay.auth(sign).then(() => subscribe(false)).catch(error => relayFailed(url, error))
          } else relayFailed(url, reason)
        },
      })
      subscribe(true)
    }

    restartTimer()
    for (const url of hiddenRelay.relays) useRelay(url).catch(error => relayFailed(url, error))
  })
}

// Returns the valid events matching the filters.
async function requestEvents(secretKey, hiddenRelay, filters) {
  const results = await rpc(secretKey, hiddenRelay, 'request_events', { filters })
  return results.flatMap(r => r.events ?? []).filter(event => NostrTools.verifyEvent(event))
}

// Resolves if the hidden relay accepted the event, throws otherwise.
async function publishEvent(secretKey, hiddenRelay, event) {
  const [result] = await rpc(secretKey, hiddenRelay, 'publish_events', { events: [event] })
  const entry = result.results?.find(r => r.id === event.id)
  if (!entry) throw new Error('the response does not mention the event')
  if (entry.accepted !== true) throw new Error(`rejected by the hidden relay: ${entry.message || 'no reason given'}`)
}
