# Multi Tetris

A shared-Board Tetris Game in which one or more Players drop Pieces into the same well.

## Language

**Game**:
A match with a fixed Player count, one shared Board, and a phase of created, started, or completed.
_Avoid_: Match, session

**Player**:
A participant in a Game, with an id, name, score, next Piece, and whether the Player is AI.
_Avoid_: Client, user

**Board**:
The shared well, 10 cells wide per Player and 20 visible rows tall.
_Avoid_: Grid, playfield

**Piece**:
A tetromino with a type, rotation, and translation. Active Pieces may occupy cells above the visible well.
_Avoid_: Tetromino, block

**Block**:
One locked cell on the Board, owned by the Player who placed it.
_Avoid_: Cell, tile

**GameState**:
The live in-memory snapshot of a Game used by the rules engine.
_Avoid_: GameState DTO, packet, payload

**PlayerState**:
A Player's id, name, next Piece, score, and AI flag inside GameState.
_Avoid_: PlayerState DTO, packet, payload

**GameState DTO**:
The wire snapshot of a Game, including Game id and snapshot creation time.
_Avoid_: GameState, packet, payload

**PlayerState DTO**:
The wire snapshot of one Player and optional active Piece, used between clients.
_Avoid_: PlayerState, packet, payload

**Snapshot timestamp**:
The Unix-millisecond instant at which a DTO snapshot was produced.
_Avoid_: createdAt, Game creation time
