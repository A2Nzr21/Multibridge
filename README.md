# MultiBridge V2

Single-process, multi-port P2P TCP/UDP tunnel over [Hyperswarm](https://github.com/holepunchto/hyperswarm). One process, one bridge id, **many ports** — all multiplexed over a single peer-to-peer link. No port forwarding, no VPN, no public server.

Built for **Sunshine + Moonlight** game streaming (which needs ~8 ports at once), but works for anything that needs several ports tunnelled between two machines.

> Same core tech as [NAT-bridge](https://github.com/Lawtro37/nat-bridge) (GPL-3.0), rebuilt so all ports share **one** window/process instead of one process per port.

## Requirements

- **Windows desktop:** Windows x64 with .NET Framework 4.8 and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). The EXE bundles Node and app dependencies. It unpacks a versioned copy under `%LOCALAPPDATA%\KTG\MultiBridge` on first use.
- **From source:** install [Node.js](https://nodejs.org) (tested with 24), run **npm ci**, then **npm start**. Open the loopback URL printed in the terminal. Keep the terminal open until you stop the bridge.

## Install MultiBridge V2

**Upgrading from V1 is manual.** Close V1 and keep its executable as a fallback. Download `MultiBridge-V2.exe`, `manifest.json` and `manifest.sig` from the same [official release](https://github.com/A2Nzr21/Multibridge/releases). Verify the files together as described below. Put the EXE in a separate, private folder you can write to and point your shortcuts there. Keep the exact filename, including capitalization, for updates.

### Desktop updates

Once per launch, when the desktop panel is ready and idle, it checks GitHub for a newer stable release. The CLI and source web panel do not run this check. An unavailable feed or invalid signature leaves the app usable without an offer.

- **Later** dismisses the offer for this session. **Update** downloads the EXE and authorizes installation on normal close. The app verifies the signed manifest, size and SHA-256. After a failure, choose **Retry** or **Later**.
- **Cancel** in the update prompt stops a download or withdraws approval for an already prepared update. Starting a bridge interrupts an unfinished transfer. A completed update can remain pending while the bridge runs; disconnect to see the prompt again and cancel before closing.
- Wait for the ready message, then close the desktop window normally. Closing early abandons an unfinished download. After a clean shutdown the helper attempts installation without relaunching the app. Close other instances too. Check the EXE's **Properties > Details** before the next start.

### Manual recovery

The helper uses a single transaction for the replacement and backup. It requires a writable local NTFS folder with **Transactional NTFS (TxF)** enabled. Microsoft has deprecated TxF. If transactions are unavailable, the EXE is renamed, read-only or busy, or permissions prevent replacement, use the manual install steps above with a verified release. Keep the previous version until you have checked the new one.

The replacement inherits the folder's permissions. The helper skips installation if the replacement's owner, primary group or discretionary access control list (DACL) differs from the original's. It does not check custom integrity labels or auditing rules. If you rely on these settings, choose **Later**, install manually and reapply the settings before use. Check **Properties > Security** and avoid folders writable by other users.

To undo a completed update, close all instances. Find the sibling `MultiBridge-V2.exe.<32 hex digits>.bak` for the version you want. Verify it against that version's trusted signed release or a previously recorded SHA-256. Move the current EXE aside, **copy** the verified backup to `MultiBridge-V2.exe`, then check permissions and version. If the backup is missing or uncertain, install a fresh verified copy instead. Never run a `.partial` or `.tmp` file.

## Host or join a game

Double-click **MultiBridge-V2.exe** on each PC. The desktop panel opens in WebView2 without a command window. Closing it stops the local bridge. The control service listens on 127.0.0.1 only.

The controls at the upper left close (red), minimize (yellow), and maximize or restore (green). Drag the top bar to move the window, double-click it to toggle size, or drag an edge to resize. Short transitions follow the Windows animation preference by default. If Windows animations are off, select **Enable motion** beside **Activity log** to turn them on in the panel. Click the logo to spin it.

The Windows desktop app checks for supported open games when the idle panel opens or regains focus. Minimized games count. Click a suggested game to apply its preset, or choose **Not now** to keep your settings. Selecting a game never starts a bridge. Invites with game or port settings take priority. Matching stays on your PC, and only matching preset IDs reach the panel. For games that share a launcher such as Java, use the manual picker.

1. **Host:** Start your game server or Sunshine. Select the matching game, click **Start hosting**, then **Copy invite**. Leaving the Bridge ID empty generates a fresh ID and secret. Share the invite privately with each friend. Multiple friends can join the same host.
2. **Join:** Paste the invite, check the game and ports, then click **Join game**. You can also enter the ID and secret manually. For older Bridge ID / Secret invites, select the same game as the host.
3. Once connected, use the address or command shown below the status. For Moonlight, add 127.0.0.1 with the default binding. The host can check friends and ping here too.

The setup form returns when you disconnect. An amber dial means the bridge is starting or reconnecting. Select **Cancel** to return to setup. A violet **Waiting for friends** screen means the host can share the invite. The dial turns green when connected. If the last friend leaves, the host returns to the waiting screen and can keep using the same invite.

Open **Network and ports** to edit the TCP/UDP list or change where the client listens. **This PC only** keeps listeners on loopback. **LAN IP** selects one local interface and **Whole LAN** listens on all IPv4 interfaces. Use LAN settings only on trusted networks. Open **Activity log** for diagnostics. The language button switches between English and Persian.

## Manual usage

```bash
node multibridge.js <host|client> <bridge-id> [options]
```

| option | meaning |
|---|---|
| `--preset sunshine` | built-in Sunshine port set (see below) |
| `--ports tcp:47989,udp:47998` | explicit `proto:port` list (repeatable via commas) |
| `--secret <pass>` | shared secret; **both sides must match** (lightweight auth) |
| `--config <file.json>` | load `{ mode, bridgeId, secret, ports:[{proto,port}] }` |
| `--lan` | (client) bind listeners on `0.0.0.0` for other LAN devices |
| `--bind <addr>` | (client) bind listeners on a specific address |
| `--verbose` / `-v` | per-stream logging |

Use the same port list on both sides. The client listens on each port. The host connects to the matching port on its own LAN address, falling back to loopback. Use `--target 127.0.0.1` on the host for loopback-only services.

Example (replace the sample ID and secret on both PCs):

```bash
# on the Sunshine PC
node multibridge.js host   my-bridge-id --preset sunshine --secret hunter2
# on the Moonlight PC
node multibridge.js client my-bridge-id --preset sunshine --secret hunter2
```

### Sunshine preset ports

| proto | port | use |
|---|---|---|
| tcp | 47984 | HTTPS / pairing |
| tcp | 47989 | HTTP |
| tcp | 48010 | RTSP |
| udp | 47998 | Video |
| udp | 47999 | Control |
| udp | 48000 | Audio |
| udp | 48002 | Mic / gamepad |
| udp | 48010 | RTSP-over-UDP |

## Generate a bridge id + secret

```bash
MultiBridge-V2.exe genid      # or: node multibridge.js genid
```

Prints a fresh random `bridge-id` and `secret`. Use the **same pair** on both machines; keep the secret private.

## Build a standalone .exe

Build on Windows x64 with x64 Node.js 24.19.0 and npm, the .NET 10 or 11 SDK, the .NET Framework compiler and Windows PowerShell. The build restores packages from npm and NuGet. To bundle another Node version, refresh its redistribution notices and update the version check in `build.js` together.

```bash
npm run build
```

Produces `MultiBridge-V2.exe` in this folder. Set `MB_OUT` to an absolute output file path in an existing directory to build elsewhere. Explicit `host` and `client` arguments run the CLI.

### Verify a release

Use a trusted checkout of the matching release tag (`v2.0.0` for this version). In Windows PowerShell 5.1, from the checkout root, point the verifier at the folder containing all three downloaded files:

```powershell
powershell.exe -NoProfile -File .\test\release.ps1 -Directory C:\Downloads\MultiBridge
```

The verifier checks the detached RSA signature on the exact manifest bytes using the public key in `desktop/UpdateKey.cs`, then checks the EXE digest, size, x64 identity, versions and packaged files without starting it. This is a manifest signature, separate from Windows Authenticode. Stop if verification fails.

**Maintainers:** Protect the signing account and machine. The private key is a non-exportable, signing-only RSA-3072 key in the current user's Windows CNG store. Keep it out of the repository, build output and CI. Only the designated signer should run `desktop/sign-release.ps1` on reviewed final bytes in a fresh release directory. Verify the result before distribution. Rebuild and sign again after any input change.

If the key is lost, existing installations cannot authenticate a replacement key through the updater. Publish a new build with a new public pin and independently communicate the trusted source revision and key fingerprint. Users must confirm those details through a trusted independent channel, verify the new release with that source, and install manually. Never disable signature checks.

## How it works

- Both peers join one Hyperswarm topic = `sha256("multibridge:" + bridgeId)`; the host announces, the client looks it up.
- The single P2P connection is Noise-encrypted end-to-end and carries **all** ports via [`multiplex`](https://github.com/mafintosh/multiplex).
- Each new local connection opens a fresh mux stream tagged with a one-line header `"<tcp|udp> <port> <token>\n"`. UDP datagrams are length-prefixed so packet boundaries survive.
- The host only forwards to ports on **its own** configured allow-list, and (if `--secret` is set) verifies an HMAC token per stream.

## Garry's Mod / Source engine (LAN IP)

Source games refuse a `127.0.0.1` server address. The fix needs no adapter and
no administrator rights: the tunnel listens on **this PC's own LAN address**
(auto-detected, e.g. `192.168.0.2`), and Windows delivers connections to that
local address straight to the tunnel, which carries them to the host PC. The
host forwards to its own LAN address, not `127.0.0.1`, because Source servers
silently drop loopback clients.

```bash
# server PC (where srcds / the listen server runs)
MultiBridge-V2.exe host my-id --preset gmod --secret hunter2

# player PC (client mode): listen on this PC's LAN IP
MultiBridge-V2.exe client my-id --preset gmod --secret hunter2 --lan-ip
```

The host prints `target : 192.168.0.2` and the client prints the address to use:

```
  binding   : 192.168.0.2
  game ip   : 192.168.0.2  ->  connect to 192.168.0.2:27015 in the game
```

Use `--target <ip>` on the host for a service that is bound to loopback only
(`--target 127.0.0.1`), or a specific interface.

**Server setting (important for 3+ players):** every tunneled player reaches the
Source server from the same IP, and the engine only answers 2 connect packets
per second per IP (`sv_max_connects_sec`) and 3 queries per second
(`sv_max_queries_sec`). The third player then fails with "Connection failed
after 6 retries". On the host, add to `garrysmod/cfg/listenserver.cfg` (or run
in the server console):

```
sv_max_connects_sec 100
sv_max_queries_sec 100
```

In the GMod console: `connect 192.168.0.2:27015`. Add `192.168.0.2` explicitly
with `--lan-ip 192.168.0.2` if the auto-pick chooses the wrong adapter.
`--preset gmod` tunnels UDP/TCP 27015; `--preset source` adds SourceTV 27020.
Binding on the LAN IP also lets other devices on your LAN connect to it.

In **Join**, Source game presets select **LAN IP** automatically. Verify the address under **Network and ports**. For a dedicated virtual adapter, `vlan setup --addresses N` requests N addresses (default one) and requires administrator access.

## Engine (v1.2.0)

The datagram path is built to stay steady on a slow or congested link:

- **Bounded queues, drop-oldest.** Each remote endpoint has a send queue capped at
  256 KB / 256 packets. When it overflows, the oldest datagrams are dropped and
  counted, so the freshest game state always wins instead of a growing backlog
  turning into a multi-second lag spike. TCP still has full backpressure.
- **Batching.** Datagrams that arrive in the same event-loop turn are coalesced
  into one mux write (up to 16 KB / 64 packets), cutting per-packet framing and
  allocation without adding measurable latency.
- **Per-endpoint UDP routing.** Each local `address:port` gets its own mux stream,
  so two apps (or two LAN devices) on the same UDP port each receive their own
  replies. An endpoint closes after 60 s with no traffic in either direction.
- **Heartbeat.** Each client pings the host over a reserved
  `ctl` stream every 5 s. If no PONG arrives for 15 s the socket is dropped and
  Hyperswarm re-dials instead of leaving a silently stalled tunnel. Older peers
  that don't understand `ctl` still connect normally; their link simply runs
  without heartbeats.
- **Status tokens.** The status line now ends with `drops:<n> rtt:<n>ms` after
  the usual `up:`/`down:` values. `drops` is cumulative datagrams shed under
  backpressure; `rtt` is the last heartbeat round-trip (`-` when none).

## Security notes

- **Anyone who knows the bridge id _and_ secret can reach the ports you expose.** Keep both random and private. Regenerate them if you shared them publicly.
- Traffic is end-to-end encrypted (Noise). If direct hole-punching fails, Hyperswarm may relay via a public relay — still encrypted, but adds latency.
- Client listeners bind `127.0.0.1` only by default. `--lan` / `--bind` widen that — only do so on trusted networks.
- The host refuses stream headers targeting ports outside its allow-list, so a peer can't reach arbitrary local ports (e.g. 22/3389).

## Verify it works

An end-to-end self-test (spins up an isolated local DHT and checks TCP + UDP echo + secret rejection, no internet needed):

```bash
npm test          # or: node _selftest.js
npm run test:unit # framing, queues, endpoint routing, heartbeat (node:test)
npm run test:vlan # isolates DHT, binds a non-loopback IP, checks TCP + UDP
```

To run the same test through the packaged binary instead of the source:

```bash
$env:MB_EXE="$PWD\MultiBridge-V2.exe"
node _selftest.js
powershell -NoProfile -File test/desktop.ps1
python test/panel_e2e.py  # requires Python Playwright; uses a temporary WebView2 profile
```

## License

[GPL-3.0-only](LICENSE), matching the [NAT-bridge](https://github.com/Lawtro37/nat-bridge) project this builds on. See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components. The extracted app folder includes both documents and dependency licenses. When redistributing binaries, preserve the notices and provide the complete corresponding source, including build scripts, as required by GPLv3. The [release tags](https://github.com/A2Nzr21/Multibridge/tags) identify the matching source revisions.
