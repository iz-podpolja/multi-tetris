# Game snapshots travel as compact binary DTOs

Later REST, WebSocket, and client-to-client WebRTC need a GameState and PlayerState that stay small, fast to encode and decode, and able to confirm integrity. Engine GameState remains the in-memory rules model. Wire traffic uses separate DTOs: a GameState DTO for a full snapshot, and a PlayerState DTO for one Player plus that Player's active Piece. Callers supply the Game id and a snapshot creation timestamp in Unix milliseconds. One custom binary encoding is canonical on every transport, including WebRTC data channels. Browsers cannot open raw UDP sockets.

Each packet starts with a version, a type tag, and a CRC-32 over the version, type, and body. Decode checks bounds and the checksum, then fails as an Effect error. A Game has at most 8 Players. This slice adds the DTOs, codecs, mapping helpers, and the Player cap. It does not send packets over Hono, geckos, or the UI.

## Considered Options

- Serialize engine GameState as JSON. Rejected because a filled Board is large on WebRTC, and the rules model should stay independent of the wire format.
- JSON for REST and binary for realtime. Rejected because two encodings would drift.
- MessagePack, CBOR, Protocol Buffers, or FlatBuffers. Rejected because a hand-packed layout is smaller and sufficient for this domain.
- Put Game id and createdAt on engine GameState in this slice. Rejected because the current engine has neither, and callers can supply both at serialize time.
- Add a sequence number beside the timestamp. Deferred; this slice orders snapshots by createdAt only.
- Authenticate peers with a MAC or signature. Deferred; integrity here means schema checks plus CRC-32 against truncation and corruption.

## Consequences

- packages/protocol owns the DTO types and the isomorphic codec, and depends on game-logic for mapping to and from engine state.
- GameState DTO carries gameId, createdAt, phase, playerCount, scores, nested Players, the visible Board, overflow Blocks with y < 0, and active Pieces. Nested Players do not repeat gameId or createdAt.
- PlayerState DTO carries gameId, createdAt, Player fields, and an optional Piece.
- The visible Board is a dense grid. Pieces stay type, rotation, and translation because spawn and kicks live above the well.
- createGame accepts only an integer playerCount from 1 to 8.
- Two snapshots created in the same millisecond cannot be ordered by createdAt alone.
- Transports stay unused, matching ADR 0002.
