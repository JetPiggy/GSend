# GSend

Send files and text straight from one browser to another. Pick what to send, hand over
a 4-digit code, and the other device receives it the moment it enters the code — over a
direct WebRTC connection, so the files never touch a server. Have two devices remember
each other once and the code stops being necessary between them: they find each other
on their own.

Live at **[gsend.cc](https://gsend.cc)**.

## How it works

```
Browser A  ──WebSocket──►  Cloudflare Worker  ◄──WebSocket──  Browser B
   │         (4-digit code, SDP + ICE only)                       │
   └──────────────── WebRTC DataChannel (the actual bytes) ───────┘
```

1. **A** picks the files or text to send, then asks for a code. The Worker reserves a
   random 4-digit code, valid for 60 seconds.
2. **B** enters the code or scans the QR, and is connecting at once. The code is burned
   on first use.
3. The two browsers exchange SDP and ICE candidates through the Worker and hole-punch
   a direct connection. The server never sees file content.
4. The queue starts moving as soon as the data channel opens — no second confirmation.
   **A** sees the device arrive and can stop the session at any point.
5. Both sides stay connected and can keep sending files and text until either closes
   the page. If both people press "Remember", the two devices also remember each other,
   so the next transfer between them needs no code at all. Nothing is remembered
   otherwise: sending one file to someone does not put them in your device list.

The server's only job is introductions. It stores a session's keys and expiry in a
Durable Object and nothing else — no accounts, no database, no file storage, no logs
of what was sent.

## Security model

A 4-digit code is only 10,000 possibilities, so it is protected by three things at once:

- the code expires 60 seconds after it is created;
- it is burned the moment one device joins, so a guesser gets "already used";
- joins are rate limited per IP (12 attempts per minute).

There is deliberately no approval step: the point of the flow is that entering the code
is enough to start receiving. That trades away a fourth protection, so the sender is
told the instant a device is through and can stop the session mid-transfer from the
same screen. A guesser who lands inside the 60-second window gets what is queued, which
is the cost of the shorter path; a distributed attacker with enough addresses to cover
10,000 codes in a minute is the case this does not defend against.

Resuming after a network drop uses a 256-bit session key, not the code.

**Paired devices are a different problem**, because no code is involved at all. Each
browser generates a keypair whose private half is non-extractable, and a pairing — made
during a code session, and only once both people have asked for it — records the other
side's public key. From then on both devices derive the
same signalling room name from a shared 256-bit secret, so they meet without the server
holding any membership, account or device list — it only ever sees an opaque name, and
one that is recomputed every six hours so it cannot become a lasting label. Knowing that
name is still not enough to receive anything: the two devices prove themselves to each
other over the encrypted data channel, checked against the key stored at pairing time,
and an unproved peer is refused before a single byte moves.

The trade is honest: the secret is long-lived and sits in the browser's storage, which
is a different risk profile from a code that dies in 60 seconds. Anyone with your
unlocked device can join your group — but at that point they have your device.

## Running it locally

```bash
npm install
npm run dev      # http://localhost:5173 — runs the app and the Worker together
```

Open the page in two browser windows to test a transfer against yourself.

Other commands:

```bash
npm run check    # TypeScript across the app, the Worker and the Vite config
npm run build    # production build into dist/
npm run deploy   # build, then deploy the Worker + static assets to Cloudflare
npm run cf-typegen  # regenerate worker-configuration.d.ts after editing wrangler.jsonc
npm run icons       # regenerate the app icons after changing the artwork
```

### Enabling the relay (optional)

Without this the app works, but connections that need a relay will fail. Create a TURN
key under **Realtime → TURN** in the Cloudflare dashboard, then:

```bash
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

Cloudflare Realtime TURN includes 1,000 GB of relayed traffic per month, then charges
$0.05/GB. `/api/stats` reports how many sessions actually used the relay.

### 中文快速開始

1. `npm install` 安裝套件(只需一次)。
2. `npm run dev`,瀏覽器開 `http://localhost:5173`。
3. 開兩個視窗:一邊拖進檔案後按 **產生數字碼**,另一邊輸入該碼按 **加入並接收**。
4. 加入後會直接連線,不需要再按同意。想讓檔案直接寫進某個資料夾(Chromium 桌面版),
   在連線中或傳輸畫面按 **選擇儲存資料夾**;兩邊接著可以繼續互傳檔案和文字。
5. 要上線時執行 `npm run deploy`(需要先 `npx wrangler login`)。

## Deploying

First time only:

```bash
npx wrangler login
npm run deploy
```

The Worker serves both the static site and the `/api/ws` signalling endpoint from one
origin, so there is nothing else to host. Durable Objects run on Cloudflare's free plan
(they are declared as SQLite-backed classes in `wrangler.jsonc`).

## Layout

| Path | What lives there |
| --- | --- |
| `worker/index.ts` | Routes `/api/ws`, allocates codes, rate limits joins |
| `worker/session-room.ts` | One Durable Object per code: pairing, relaying SDP/ICE, expiry |
| `worker/join-guard.ts` | Per-IP token bucket against code brute-forcing |
| `worker/turn.ts` | Mints short-lived TURN relay credentials, STUN-only without a key |
| `worker/relay.ts` | Same-origin E2EE R2 HTTP/3 chunk relay (4 MiB concurrent chunks, delete on read) |
| `worker/nearby-room.ts` | In-memory same-network nearby discovery room (IPv4 /32 or IPv6 /64, zero storage) |
| `shared/protocol.ts` | Message types shared by the browser and the Worker |
| `src/core/peer.ts` | RTCPeerConnection, perfect negotiation, dual-STUN symmetric NAT detection, data channels |
| `src/core/e2ee.ts` | Per-session ECDH P-256 -> HKDF -> AES-256-GCM crypto manager |
| `src/core/crypto-worker.ts` | Dedicated Web Worker for off-main-thread chunk encryption/decryption |
| `src/core/relay-transport.ts` | Concurrent HTTP/3 E2EE R2 chunk pipeline + corporate proxy upload probe |
| `src/core/transfer.ts` | Chunked file transfer (WebRTC + R2), backpressure, small-file priority, acks, resume |
| `src/core/wakelock.ts` | Screen Wake Lock keeper to stop phones locking mid-transfer |
| `src/core/nearby.ts` | Client for same-network foreground nearby discovery |
| `src/core/zip.ts` | Zero-dependency STORE-mode ZIP packer for dropped folders |
| `src/core/client.ts` | Session state machine the UI subscribes to |
| `src/core/sink.ts` | Where received bytes land: the person's own folder, OPFS, or memory |
| `src/core/identity.ts` | This device's keypair and the id derived from it |
| `src/core/devices.ts` | Paired devices, the shared secret, and the derived meeting point |
| `src/core/group.ts` | The socket that keeps this device findable by the others |
| `src/core/handshake.ts` | The mutual proof two devices exchange over the data channel |
| `worker/device-group.ts` | The rendezvous room: presence and signalling, no membership |
| `src/core/opfs-worker.ts` | Owns the filesystem handles off the main thread |
| `src/ui/` | React screens |
| `public/` | Manifest, icons, service worker, privacy page |
| `scripts/make-icons.py` | Regenerates the icon PNGs from the pig's face (`npm run icons`, needs Pillow) |
| `scripts/subset-fonts.py` | Cuts the brand fonts down to the characters GSend shows (`npm run fonts -- <font folder>`) |

## Current status

Working and verified browser-to-browser: staging files before the code exists, code
pairing, QR deep links, file transfer in both directions (byte-exact at 32 MB), the text
channel, per-file progress and cancel, and the join error paths. Verified on real
devices over a real network, not just two tabs on one machine.

**Reconnection** survives a page reload on either side: session credentials live in
`sessionStorage`, each page load carries an instance id so a peer can tell a network
blip (keep the connection, restart ICE) from a reload (rebuild the connection), and
the client retries for the same five minutes the server keeps the room open. Mobile
Safari needs this because it closes the signalling socket and suspends WebRTC when a
tab goes to the background, and a bfcache restore does not reliably report it.

**Received files stream to disk**, not into tab memory, and there is no fixed size
ceiling. Where the File System Access API exists (Chromium desktop), the receiver can
pick a folder — from the device list, while connecting, or during the session — and
every chunk is written straight into the destination file. The choice is remembered and
restored for as long as the browser keeps the grant. Joining itself never opens the
picker: a system dialog appearing where someone pressed Enter to connect read as the app
misbehaving, and files that arrive before a folder is chosen are simply saved from
browser storage instead. Nothing beyond a couple of megabytes is held on the way, so the
limit is free disk space and a finished file is already saved. That couple of megabytes
is deliberate: frames carry under 64 KB each, and writing every one on its own cost a
round trip into the browser's file machinery per frame, so both storage paths gather a
file's frames into writes of about 2 MB. The trade is that those writes are
committed by the browser only when the stream closes: a dropped connection is survivable
because the stream outlives it, but a page reload is not, so a half-received file on that
path is not offered for resume.

Everywhere else the bytes go to the origin-private filesystem through a dedicated worker
and a sync access handle, which is the one OPFS write path available on every target
(Chrome 102, Chrome Android 109, Firefox 111, Safari and iOS Safari 15.2). That path is
quota-bound, so the per-file ceiling is derived from what the origin actually reports
rather than hard-coded — several GB on a typical desktop — falling to 256 MB only where
OPFS is unusable, such as Safari private browsing. Either way the receiving side is the
one that refuses a file it has no room for, since only it can see its own storage.

A disk slower than the network does not end up in memory either. The receiver
acknowledges bytes only once they are on storage, and the sender pauses while it is more
than 32 MB ahead of those acknowledgements, so a USB stick or a busy phone sets the pace
of the transfer instead of filling the tab until it crashes.

**Devices remember each other after one pairing, if both people ask.** A browser
generates a keypair on first use and keeps it, with the devices it has paired with, in
IndexedDB. Pairing rides on the ordinary code flow: once the channel is open the two
sides exchange public keys and prove them by signing each other's nonce. The proof on
its own records nothing. Each screen then offers "Remember", and only once both people
have pressed it does one side hand over the group secret and each write the other down;
whoever pressed first sees that it is waiting for the other. Every code session used to
pair the two devices automatically, so one file sent to a colleague put them in your
group for good: they saw when your other devices were online, and your device answered
their calls without asking. A yes cannot be taken back within the session, because one
withdrawn while the other side's was on its way would leave one device paired and the
other not; "Unpair" undoes it afterwards. Once paired, the two appear in each other's
device list with live presence, and sending is one click with no code, no QR and no
typing. The destination folder is remembered too, so a file sent to a paired device is
written where it belongs without anyone touching the receiving machine.

Each device names itself, and the name it gives is updated whenever two paired devices
meet again, by code or not. A device can also give another one a name of its own in
the device list. That name stays in its browser and is never sent; cleared, the list
goes back to the name the other device gives itself.

A tab still running a build from before this pairs the old way, on its own, the moment
the proof is through: it lists the newer device at once, and if it is the side that
hands over its group, it sends the secret unasked. The newer device keeps that secret
without using it and offers "Remember" as usual. Pressing it completes the pairing on
both sides, since the older tab has already agreed in its own way. Not pressing it
leaves the older tab listing a device that never comes online, until it is unpaired
there.

Presence works because the group's signalling room is addressed by a name derived from
the shared secret, and the Worker addresses rooms by name alone. That means the whole
feature needs no server-side state: no registry, no accounts, nothing to leak. The
per-window derivation costs one reconnect every six hours, which the client schedules
for itself.

Because that room outlives any single session, every message in it names the session it
belongs to. A session opens only on an explicit call, and only on a device that is not
already busy — a busy one says so and the caller is told. The answer is explicit too:
the called device acknowledges straight away, and the caller rings again every two
seconds until it does, resending its opening offer each time, because a call sent while
the other device's socket was reconnecting used to vanish and leave "Connecting" on
screen for good. A device that never answers is reported as unreachable after about
twelve seconds. A second call from the same device replaces a session that never got
going rather than being refused as busy, since that device only calls again once it has
given up on the first. Ending a session tells the other device too, so it stops instead
of retrying into the room, and a retry that slips through anyway (the other tab was
closed rather than ended) carries a dead session's name and is ignored rather than
mistaken for a new call.

Only one tab per device can be the one the others reach. Two tabs used to take the room
from each other every second, splitting each call between them; now the tab that was
replaced steps aside and says so, and takes the room back when it is brought to the
front or its "Use this tab" button is pressed.

**A dead connection to the server is noticed.** A socket whose network went away — a
phone switching from Wi-Fi to mobile data, a laptop waking from sleep, a tab frozen in
the background — can sit open for minutes with no close event, swallowing every message
sent into it. Both kinds of room answer a ping without waking up (a Durable Object
automatic response), so the client probes every 20 seconds and again whenever the page
returns to the front, and replaces a socket that stops answering. The rendezvous room
uses the same pings from the other side: a member silent for two minutes is dropped from
everyone's device list, instead of being listed as online while unable to answer.

iOS is the weak spot. Safari evicts IndexedDB for a site that has not been used in seven
days unless it is installed to the home screen, so a pairing there can lapse and need
redoing; the app asks for persistent storage, which helps, and an installed copy is
markedly safer.

**Anonymous connection counts** are recorded so the TURN question can be settled with
evidence: one record per session saying whether a direct connection worked and whether
it was made over a local network or punched through NAT. Sessions between paired devices
report too, from the side that makes the offer; they used to go uncounted. No addresses, no timestamps
beyond the day, no session identifiers, nothing tied to a person. The totals are public
at `/api/stats`.

**A received file stays available until it is saved.** On the browser-storage path it
sits in the origin-private filesystem, and its row survives a reload, a dropped
connection, and the session going quiet — the download link is rebuilt from the file on
disk. It also survives the other side ending the session, which is how most sessions end:
the closing screen lists every file still waiting, with its save button and "Save all". Backgrounding a phone mid-transfer no longer costs you the file. On the
direct-to-disk path there is nothing to keep available: the file is already where it was
asked to go, and the row says so instead of offering a save button.

**Several received files save with one press.** Once two or more are waiting, a "Save
all" button appears above the list and hands over every file not yet saved. Which route
it takes is a question of how reliably the files actually arrive. Where a folder can be
had (Chromium desktop) it asks for one and writes them all into it, because a browser
asks before the second download and drops the rest until that is answered — two photos
became one saved photo, with both rows claiming to be saved. Writing into a folder is
also the only route that reports per file whether the write happened, so the rows can
say which name each file landed under. The folder has to be one Chrome will hand over:
it refuses Downloads, Desktop and Documents themselves (only folders inside them), which
is exactly where the picker opens. So a refusal saves nothing rather than falling back to
downloads, and the note that follows says to make a folder inside Downloads and pick
that. iPhone and iPad get the share sheet, which takes
the whole set and offers "Save to Files" or the photo library. Anywhere else it is still
one download per file, spaced a moment apart, followed by a note about allowing them.
Rows remember which files were saved, across a reload too, so the button never hands the
same file over twice.

**A receiver can reload mid-transfer and carry on.** The bytes are already on disk, and
the transfer's metadata rides along in `sessionStorage`, so a reloaded page reopens the
file, asks it how many bytes actually arrived, and tells the sender where to pick up.
The byte count is read from the file rather than remembered, so it cannot drift.
Verified by reloading the receiver 19 MB into a 128 MB transfer: it finished byte-exact.

**A sender cannot resume across its own reload, ever.** A browser will not let a page
re-read a file the user picked before a reload, so that side has to re-pick it. That is
a platform rule, not a gap to close, so the reloaded sender tells the other side to stop
waiting instead of leaving a row stuck at a percentage.

**Installable.** A web app manifest and a small service worker make GSend addable to a
home screen or installed from the address bar. On iOS this matters beyond the icon: an
installed copy gets its own storage treatment instead of sharing Safari's, which is
where received files wait to be saved. The worker is deliberately narrow — documents
always come from the network, and only content-hashed build assets are served from
cache — so an installed copy can never get stuck on an old version.

**English and Traditional Chinese**, detected from the browser and switchable from the
header. Because the two devices may be reading different languages, a stopped transfer
travels as a code rather than a sentence and is phrased by whoever is looking at the
screen — cancel from an English device and the Chinese one says 傳送方已取消.

**Shareable from the system.** An installed copy appears in Android's share sheet.
Sharing to GSend opens a session and shows the code straight away, with the shared files
already queued — the same path the landing screen now takes, since a share is a
statement of intent and should not land on an empty screen. Chromium only: Safari has no
share target.

**Fast three-tier relay & sub-second pairing.** Mobile carriers put customers behind
carrier-grade NAT, where STUN hole punching cannot work and WebRTC TURN (especially
SCTP-over-TCP/TLS) often crawls at a few hundred KB/s. GSend now pre-warms ICE candidates
while the 4-digit code is displayed, detects symmetric NAT in ~300 ms using both STUN
servers, and escalates after ~0.8–2 s (instead of 6 s) into a **same-origin E2EE
Cloudflare R2 HTTP/3 concurrent pipeline** (`4 MiB` AES-256-GCM chunks encrypted in a
dedicated Web Worker, 4 parallel streams in both directions, deleted immediately after
delivery). Direct P2P (`lan` / `internet`) still wins whenever possible at zero server
cost; if a corporate proxy blocks HTTP uploads to `gsend.cc`, the client probes and falls
back automatically to **Cloudflare Realtime TURN**.

**Nearby discovery on the same network.** While GSend's home screen is open in the
foreground (active within 10 minutes), devices sharing the same public IPv4 `/32` or IPv6
`/64` appear as random animal names in an in-memory room (zero storage). Clicking one
starts a regular 4-digit code session and sends that code to the chosen peer, which only
joins after confirming the matching digits.

**Quality-of-life upgrades.** Global `Ctrl+V` / `Cmd+V` image and file pasting, recursive
folder drag-and-drop (packed on the fly as uncompressed STORE-mode ZIP), inline image
thumbnails, a one-click "Receive from phone (QR)" shortcut, and Screen Wake Lock to keep
phones awake during large transfers.

**A privacy page** at [/privacy](https://gsend.cc/privacy) sets out exactly what the
server handles, what it never receives, what stays on your device, and who else is
involved (the host, which also counts visits with Cloudflare Web Analytics, and the STUN
servers that see an IP address during connection setup). In English and Traditional
Chinese.

Known gaps, all scheduled:
- **`showSaveFilePicker()` is not used yet.** On Chromium desktop and Chrome Android it
  would let a large file stream straight to the user's chosen location instead of being
  handed over as a blob afterwards. Safari and Firefox have no picker, so the blob path
  has to exist regardless.
- **Cancelling a large transfer takes a few seconds to reach the other side.** Control
  messages ride a separate channel, but they share one congestion-controlled transport
  with the bytes already queued, so a cancel waits behind them. The sender stops
  immediately; the receiver's row catches up shortly after.

See `PLAN.md` for the full roadmap and the decisions behind it.

## Licence

[MIT](LICENSE), except the GSend and JetPiggy names, the app icons and the pig artwork,
which are not covered; the fonts keep their own licences. See [NOTICE](NOTICE).
