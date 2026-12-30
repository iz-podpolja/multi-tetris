# Networking is a standalone WebSocket and WebRTC transport

Multiplayer needs a dependable path between browser and server, and a low-latency path between browsers. packages/networking provides both and nothing else. A Connection is a client-server link: WebSocket first, with automatic fallback to HTTP long-polling behind the same message API. A Room is an opaque group of Connections. A Peer is a browser in a mesh: joining a Room opens WebRTC data channels to every other Connection in it. App payloads are opaque bytes, so networking never imports protocol, game-logic, database, or app code, and callers encode and decode the DTOs from ADR 0003.

The server attaches to the host's Node HTTP server, so Hono, WebSocket upgrades, and polling share port 3001. Host callbacks authorize Room joins and check Origin, with a same-host default for Origin. The server can unicast or broadcast to a Room. Client-server frames separate JSON control messages from binary app payloads.

Signalling uses the Connection. The server relays SDP and ICE only between Connections that share a Room. The lexicographically smaller Connection id makes the offer, with trickle ICE. Each pair gets one unordered data channel with `maxRetransmits: 0`, because a late game snapshot is worth less than the next one. Hosts inject ICE servers; the default is public STUN, and TURN is optional.

A failed P2P link is reported for that Peer while the other links stay up. The server never relays P2P payloads, so state that must converge goes over client-server. Reconnect is automatic, but it creates a new Connection id, rejoins the Rooms, and rebuilds the mesh.

A live socket stays on the process that accepted it. Running several server instances therefore requires sticky sessions, a host-provided store adapter for cluster-wide Connection and Room membership, and a host-provided bus adapter that forwards unicast, broadcast, and signalling. The defaults are in-memory and cover one process.

## Considered Options

- Keep geckos for client-server. Rejected because it is WebRTC between a browser and Node, not browser P2P, and it has no HTTP fallback when WebRTC is blocked.
- Socket.IO. Rejected because it brings its own protocol and client for the fallback and Rooms we need, and still leaves P2P and signalling to us.
- Describe P2P as raw UDP. Rejected because browsers cannot open raw UDP sockets. An unordered data channel without retransmits is the closest thing they offer.
- Reliable, ordered P2P channels. Rejected because one lost packet would hold up newer snapshots, and client-server already provides reliable delivery.
- Relay P2P payloads through the server when a link fails. Rejected because it hides the failure and adds a second server path for data that client-server already makes consistent.
- Put Redis inside the package. Rejected because it would force one deployment choice on every host, including a single process that needs none.
- Add Connection, Peer, and Room to the glossary. Rejected because they are transport terms, not game terms. Player remains the participant in a Game.

## Consequences

- This ADR changes no code. Later work replaces the geckos stub in apps/server.
- apps/ui and apps/server compose networking with protocol. Neither package depends on the other.
- Client-server traffic is reliable, so a lost packet can delay later messages on that Connection.
- Order is guaranteed only within one Connection, not across a Room. P2P payloads can be lost or arrive out of order.
- A Room can have a partial mesh. Callers must handle a missing Peer and must not treat P2P as the only copy of any state.
- Callers must not use a Connection id as a Player id, because it changes on reconnect.
- A full mesh grows with the square of the Room size: 8 Connections, matching the 8-Player cap, need 28 links.
- Without TURN, some Peers will not connect to each other. TURN, sticky sessions, and a real store and bus are host deployment choices.
