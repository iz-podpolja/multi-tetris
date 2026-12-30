# `networking`

Moves opaque bytes between browsers and a Node server, and directly between browsers. It has two transports:

- **Client-server:** WebSocket, with automatic fallback to HTTP long-polling.
- **P2P:** a full mesh of unreliable WebRTC data channels between browsers in the same Room, set up through the client-server link.

> **Status:** this README is the contract for a later implementation. Today `createNetworkingClient` and `createNetworkingServer` are stubs that do nothing. The behavior below is settled. Method names, option names and wire field names are not, and [Not settled yet](#not-settled-yet) lists the other gaps.

[ADR 0004](../../docs/adr/0004-standalone-websocket-and-webrtc-networking.md) records why the design looks like this.

## Boundary

`networking` is a standalone transport package. It may use npm dependencies such as `effect`. It must not import `protocol`, `game-logic`, `database` or app code.

| `networking` owns                                 | The caller owns                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| Opening, monitoring and reopening links           | What the bytes mean, and how they are encoded and validated      |
| Room membership and roster                        | Which Rooms exist, and who may join them                         |
| Unicast and Room broadcast                        | When to send, and to whom                                        |
| WebRTC signalling and the mesh                    | Recovering state that was lost in transit                        |
| Store and bus interfaces, with in-memory defaults | Real store and bus implementations, TURN servers, sticky routing |

The package has two entry points, built separately:

| Import              | Runs in | Factory                  |
| ------------------- | ------- | ------------------------ |
| `networking/client` | Browser | `createNetworkingClient` |
| `networking/server` | Node    | `createNetworkingServer` |

## Terms

- **Connection:** one client-server link, identified by a Connection id. It is the same concept over WebSocket and long-polling. A reconnect creates a new Connection with a new id.
- **Peer:** another browser in the mesh, addressed by its Connection id. The server is never a Peer.
- **Room:** a group of Connections under an opaque id chosen by the caller. A Connection may be in several Rooms at once.

None of these is a Player. A Player is a participant in a Game, and `networking` knows nothing about Games. The caller maps Connection ids to Players and updates that map after a reconnect.

## Overview

```mermaid
flowchart LR
  BrowserA[Browser A]
  BrowserB[Browser B]
  Server[Networking server]
  Store[Store adapter]
  Bus[Bus adapter]
  BrowserA -->|"WebSocket or long-poll"| Server
  BrowserB -->|"WebSocket or long-poll"| Server
  BrowserA <-->|"unreliable data channel"| BrowserB
  Server --> Store
  Server --> Bus
```

|               | Client-server                        | P2P                                         |
| ------------- | ------------------------------------ | ------------------------------------------- |
| Carries       | JSON control and binary app payloads | Binary app payloads only                    |
| Lost messages | Not lost while the Connection lives  | Can be lost, never retransmitted            |
| Order         | Kept within one Connection           | Not guaranteed                              |
| Use for       | State that must converge             | Frequent updates that the next one replaces |

## Client-server

### Attaching to the host's HTTP server

The host creates the Node HTTP server and passes it in. `networking` does not open a port. Ordinary HTTP routes, WebSocket upgrades and long-polling therefore share one port, which is 3001 in `apps/server`.

- The package handles only its own upgrade and polling requests. Everything else goes to the host's routes untouched.
- Node calls every `request` listener for every request. The polling handler must stop the host's framework, such as Hono, from also answering a polling request.
- Stopping `networking` closes its Connections. It does not close the host's HTTP server.
- A live link stays on the process that accepted it.

### WebSocket and long-polling

The client tries WebSocket first. If that cannot be established, it falls back to long-polling without the caller doing anything. Both transports expose the same message API and provide the same Rooms, roster, signalling and ordering.

With long-polling, the client keeps one request open to receive and sends with separate requests. The server answers the open request as soon as it has something to deliver, or after the hold time, and the client immediately opens another. The Connection counts as live for as long as a poll is open, and the disconnect limit covers only the gap between polls. See [Timers](#timers).

Two consequences for the implementation:

- Separate HTTP requests can arrive out of order, so polling needs its own sequencing to keep per-Connection order.
- The UI and server use different ports in local development, so polling is cross-origin there. Responses need CORS headers for origins that the Origin check accepted.

### Frames

Every client-server message is one of two kinds, and the receiver can tell which without looking inside an app payload.

| Kind    | Encoding | Contents                                                                 |
| ------- | -------- | ------------------------------------------------------------------------ |
| Control | JSON     | Room join and leave, roster, signalling, fallback, and ping on WebSocket |
| App     | Binary   | The caller's bytes, unchanged                                            |

Control frames are internal. Callers see their effects, such as a roster change, and never send or receive them directly. App payloads are never parsed, logged as text or converted to JSON.

### Origin check

A host callback decides whether to accept a request based on its `Origin`. It applies to WebSocket upgrades and to polling requests, before a Connection is created.

By default, the hostname in `Origin` must match the hostname the request was sent to. Ports are ignored, so UIs on `localhost:3000` and `localhost:3002` can reach a server on `localhost:3001`. Provide a callback when the UI and server have different hostnames, or when a proxy rewrites `Host`.

The Origin check stops other websites from connecting through a visitor's browser. It is not authentication, because a non-browser client can send any `Origin`.

## Rooms

### Joining

1. The client asks to join a Room by id.
2. The server calls the host's join callback with the Connection and the Room id.
3. If the callback refuses, the client gets an error. The Connection is not added to the Room, sees no roster and starts no P2P links. Its other Rooms are unaffected.
4. If the callback accepts, membership is written to the store. The new member receives the roster and existing members are told about it.
5. The new member and the existing members start [connecting to each other](#p2p).

The callback runs on every join, including the automatic rejoin after a reconnect. A Connection that was allowed before can be refused later.

### Roster

A roster is the set of Connection ids in one Room. Members are told when a Connection joins or leaves, and a lost Connection leaves all of its Rooms. The roster holds no names, scores or other app data.

Being on the roster means that the server still counts the Connection as live. The browser may already be gone, or may have [reconnected under a new id](#when-a-connection-fails). It also does not mean that a P2P link to that Peer is open.

### Sending

| From   | To             | Path                                |
| ------ | -------------- | ----------------------------------- |
| Client | Server         | The client's Connection             |
| Server | One Connection | Unicast by Connection id            |
| Server | A Room         | Broadcast to every Connection in it |
| Client | A Peer         | P2P data channel                    |

Only the host can broadcast to a Room through the server. A client that wants the server to forward something sends it to the server, and host code decides what to do.

## P2P

Joining a Room starts a full mesh: every pair of Connections in the Room opens a WebRTC data channel. A Room of `n` Connections has `n(n - 1) / 2` links, and each browser holds `n - 1`.

A pair has one link even if it shares several Rooms. The link stays while the pair shares at least one Room and closes when it shares none. P2P messages carry only the app payload, so the receiver learns which Peer sent it but not which Room it concerns. Put that in the payload if it matters.

### Signalling

Before two browsers can connect, they exchange SDP descriptions and ICE candidates. These travel as control frames through the server.

- The Connection with the lexicographically smaller id sends the offer. Both sides apply the same rule, so they never offer at the same time.
- ICE is trickled: each candidate is sent when it is found, without waiting for the full list.
- The server relays signalling only between Connections that share a Room at that moment. It drops anything else.
- The server never carries P2P app payloads.

```mermaid
sequenceDiagram
  participant A as Browser A (smaller id)
  participant S as Server
  participant B as Browser B
  B->>S: Join Room
  S->>S: Join callback accepts
  S->>B: Roster, including A
  S->>A: B joined
  A->>S: SDP offer for B
  S->>B: SDP offer from A
  B->>S: SDP answer for A
  S->>A: SDP answer from B
  A-->>B: ICE candidates, both ways, through the server
  A->>B: Data channel open, app payloads go direct
```

### Data channel

Each pair has one data channel, configured with `ordered: false` and `maxRetransmits: 0`. This is the closest a browser gets to UDP, since browsers cannot open raw UDP sockets.

Callers must expect P2P messages to go missing or arrive out of order. Each message should make sense on its own and carry enough information, such as a timestamp, to discard a stale one.

Keep messages small. A large message is split into several network packets, and with no retransmission, losing one packet loses the whole message.

### ICE, STUN and TURN

The caller supplies the ICE servers. The default is public STUN only.

- **STUN** lets a browser discover its public address. It is enough for many networks.
- **TURN** relays traffic when no direct path exists, for example behind some corporate firewalls or symmetric NATs. It is optional, and the deployment has to run or buy it.

Without TURN, some pairs will never connect. Treat that as normal, not exceptional. TURN credentials reach the browser, so the host should issue short-lived ones. P2P can also reveal a browser's IP address to its Peers.

A TURN server is separate from the networking server. Using one does not change the rule that the networking server never relays P2P payloads.

## Failure and recovery

### When a P2P link fails

The client reports the loss for that Peer. Other mesh links stay up, and so does the Connection, so a partial mesh is a valid state.

`networking` does not send the missing P2P payloads through the server. State must converge over client-server: the app sends anything that matters that way, and treats P2P as a faster, optional path.

### When a Connection fails

The client reconnects automatically:

1. It opens a new Connection, which gets a **new Connection id**.
2. It rejoins the Rooms it was in, and the join callback runs again for each.
3. It builds a new mesh from the new rosters. Links under the old id are not reused.

Other members see a new Connection join and the old one leave, **in either order**. The client can notice a failure before the server does, so the new Connection may join while the old one is still on the roster. The overlap lasts until the server drops the old Connection, which can take as long as the [disconnect limits](#timers) allow.

During the overlap, one browser appears under two Connection ids. The host and other members must tolerate that:

- A join callback that limits how many Connections a Room may have must not refuse a returning browser because its old Connection is still counted.
- The old id is a Peer that no longer responds. Its P2P link fails or closes on its own, without affecting the link to the new id.
- `networking` does not know that the two ids are the same browser. Only the app can link them, using its own identity for the Player.

The package does not replay messages sent while the client was away or in flight when the link dropped. After a reconnect, the app should send a fresh snapshot.

### Timers

All of these can be overridden.

| Timer            | Default | Applies to                                                                                 |
| ---------------- | ------- | ------------------------------------------------------------------------------------------ |
| Ping interval    | 5 s     | WebSocket                                                                                  |
| Disconnect limit | 15 s    | WebSocket: time without hearing from the other side. Long-polling: time with no poll open. |
| Long-poll hold   | 20 s    | Long-polling                                                                               |

**An open held poll counts as a live Connection.** For long-polling, the disconnect limit runs only while no poll is open. It starts when a poll ends and is cancelled when the next one opens. The hold can therefore be longer than the disconnect limit without dropping idle Connections, and long-polling needs no pings.

The cost is slower detection. If a long-polling browser vanishes without closing its request, the server can take up to 35 s to notice with the defaults: 20 s for the hold to end, then the 15 s limit.

## Running several server processes

Each live link belongs to one process. Two host-provided adapters let processes act as one cluster. Both have in-memory defaults, which work for a single process only.

| Adapter | Holds or moves                                           | Must support                                                                                                                   |
| ------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Store   | Cluster-wide Connection and Room membership              | Adding and removing Connections, joining and leaving Rooms, listing a Room's members, finding which process holds a Connection |
| Bus     | Live unicast, broadcast and signalling between processes | Delivering a message to the processes that hold its target Connections, with app payload bytes unchanged                       |

To reach a Connection on another process, the sending process looks up the target in the store and forwards the message on the bus. The process that holds the link delivers it.

- The store holds membership only. It never holds app payloads or game state.
- The bus carries live messages only. It is not a queue or a history.
- The package ships no Redis or other real adapter. The host chooses one.

**Sticky sessions are required.** A long-polling client makes many HTTP requests, and each must reach the process that holds its Connection. The load balancer must route them there. Adapters do not replace this.

### Order

Order is guaranteed only within one Connection. There is no guaranteed order:

- between different Connections, even for the same Room broadcast
- between a Connection and the one that replaces it after a reconnect
- between client-server and P2P messages
- between P2P messages

## Using it with `protocol`

`apps/ui` and `apps/server` combine the two packages. Neither package imports the other.

```mermaid
flowchart LR
  State[GameState or PlayerState] --> Encode["protocol: encode DTO"]
  Encode -->|bytes| Send["networking: send"]
  Send -->|bytes| Receive["networking: receive"]
  Receive -->|bytes| Decode["protocol: decode and check"]
  Decode --> Apply[App applies the DTO]
```

An app might use them this way:

- Use one Room per Game. In the join callback, check that this Connection may join that Game.
- Broadcast GameState DTOs from the server to the Room over client-server.
- Send PlayerState DTOs to Peers over P2P. A lost one is replaced by the next.
- Decode every received payload with `protocol` and handle the failure. Its CRC-32 catches corruption but does not prove who sent the data.
- Order snapshots with the DTO's snapshot timestamp, not arrival order.

A Game has at most 8 Players. With one Connection per Player, that is up to 28 links in the mesh and 7 per browser. The limit comes from `game-logic`; `networking` does not enforce a Room size.

See [ADR 0003](../../docs/adr/0003-binary-game-state-dtos.md) for the DTO encoding.

## Not settled yet

The implementation has to decide these:

- The public API: method, event, option and error names.
- The HTTP path for upgrades and polling, and the wire format for control frames and polled app payloads.
- How long to wait before giving up on WebSocket, and whether a polling client later tries WebSocket again.
- Reconnect delay and backoff.
- Whether a reconnecting client can tell the server to drop its old Connection at once, and how the server would verify that claim.
- How a long-polling client notices a server that vanished without closing the open poll.
- Whether a failed P2P link is retried while both Peers remain in the Room.
- What happens when the host provides no join callback.
- Whether requests without an `Origin` header are accepted by default.
- Which public STUN server is the default.
- Limits on message size and on data queued for a slow Connection.
- How the store drops Connections left behind by a process that crashed.

## Out of scope

The implementation of this contract does not include:

- GameState, PlayerState, their DTOs or any other game concept.
- Authentication or authorization beyond the Origin and join callbacks.
- geckos. `apps/server` still uses `@geckos.io/server`, and replacing it is separate work.
