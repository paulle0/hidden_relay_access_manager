# Hidden Relay Access Manager

A small browser client for the [hidden relay NIP](https://github.com/paulle0/hidden_relay_nip_rpc/blob/main/hidden_relay_nip_rpc.md).
It edits the kind 3 follow list of your npub and stores it on a hidden relay.

## Use

Download the repository and open `index.html`, or put the files on any static web host
(for example GitHub Pages). There is no build step and no server part.

1. Log in with your `nsec`.
2. Enter the `nrv1...` address of the hidden relay and press **Store**.
3. The current follow list is loaded. Add and remove npubs, then press **Save** to sign the
   kind 3 event and send it to the hidden relay. **Sync** loads the newest version again.

## Good to know

- The `nsec` is stored **unencrypted** in the browser's `localStorage` until you log out.
  Anyone with access to the browser profile, and any script on the same web origin, can read it.
  When hosting, use an origin of its own. On some browsers all local files share one
  `localStorage`, so be careful which other HTML files you open.
- Save replaces the whole list. If you edit from several devices, press Sync first.
- A page served over `https://` can only use `wss://` rendezvous relays (except on localhost).

## Files

- `index.html` – page and styles
- `app.js` – user interface
- `rpc.js` – `nrv` addresses and the request/response protocol
- `vendor/` – unmodified browser bundle of [nostr-tools](https://github.com/nbd-wtf/nostr-tools) 2.27.0
