# Single-player runs game-logic in the browser

The first playable Game is one Player on a client-only `/game` page. The browser owns GameState and runs the same game-logic operations the later authoritative server will own: createGame, addPlayer, startGame, applyMove, tick, and finishGame. Networking, the game server, and the database stay unused.

A Game with playerCount 1 is the single-player model, not a separate engine. Board width is 10 cells per Player, so one Player gets a 10x20 well and later multiplayer keeps one shared Board. Pieces spawn in the center of that Player's region. game-logic owns level, lines cleared, and gravity: level starts at 1, rises every 10 cleared rows, follows the Guideline interval formula, and caps at level 15.

This slice keeps the current rules plus keyboard play: move, SRS rotate, gravity, immediate lock on a blocked downward Move, line clears, 10 points per cleared Block, and uniform random next Piece. Hard drop, hold, ghost, 7-bag, lock delay, pause, and Guideline scoring stay out.

## Considered Options

- Keep Board width at 20 cells per Player. Rejected because the target well is classic 10-wide, and width is a shared-Board rule.
- Let the client invent its own gravity timer and speed curve. Rejected because the later server must apply the same level and gravity.
- Wait for an authoritative server before shipping a playable Game. Rejected because the game itself can be proven in the browser against game-logic.
- Build a one-off single-player engine. Rejected because multiplayer will reuse the same Game, Player, and Board model.
- Adopt Guideline rules now: hard drop, hold, ghost, 7-bag, lock delay. Deferred; this slice is the current rules plus spawn, tick, Board size, and gravity ownership.

## Consequences

- The UI is temporarily authoritative. Replacing that with a server later should swap the owner of GameState, not the rules.
- Existing game-logic tests that assume width 20 * playerCount must change with the Board.
- Active Piece cells with y < 0 remain legal and are clipped from the 10x20 view. Pieces spawn above the visible well. Top-out happens only after a piece locks with any Block at y < 0.
- `/game` auto-starts a local Game. `/` is only a link to that page.
