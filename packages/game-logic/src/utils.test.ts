import { Cause, Effect, Exit, Option, Random } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  addPlayer,
  applyMove,
  type Blocks,
  type BoardBlock,
  createGame,
  finishGame,
  GameNotReadyError,
  type GameState,
  GameStates,
  getPiecePositionMatrix,
  lockPiece,
  type Move,
  MoveRejectedError,
  PieceNotFoundError,
  type PieceState,
  PlayerAlreadyInGameError,
  PlayerId,
  PlayerStateNotFoundError,
  type Position,
  type PositionQuadruple,
  removePlayer,
  serializePosition,
  startGame,
  Tetronimoes,
  tick,
  WrongPhaseError,
} from './index';

const seed = 'pieces';

function run<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runSync(effect.pipe(Random.withSeed(seed)));
}

function runError<A, E>(effect: Effect.Effect<A, E>): E {
  const exit = Effect.runSync(Effect.exit(effect.pipe(Random.withSeed(seed))));
  if (Exit.isFailure(exit)) {
    return Option.getOrThrow(Cause.findErrorOption(exit.cause));
  }
  throw new Error('expected failure');
}

function player(id: PlayerId, nextPiece: Tetronimoes = Tetronimoes.I) {
  return { id, name: id, nextPiece, score: 0, ai: false };
}

function piece(type: Tetronimoes, translation: Position, rotation: 0 | 1 | 2 | 3 = 0): PieceState {
  return { type, rotation, translation };
}

function block(position: Position, owner: PlayerId): BoardBlock {
  return { position, from: Tetronimoes.I, owner };
}

function game(overrides: Partial<GameState> & Pick<GameState, 'state' | 'players' | 'board'>): GameState {
  return {
    playerCount: overrides.players.length,
    score: 0,
    ...overrides,
  };
}

describe('createGame', () => {
  it('builds a created game whose width is 20 cells per player', () => {
    const created = run(createGame(2));
    expect(created.state).toBe(GameStates.Created);
    expect(created.board.width).toBe(40);
    expect(created.board.height).toBe(20);
    expect(created.players).toEqual([]);
    expect(created.score).toBe(0);
  });
});

describe('roster', () => {
  it('draws the same next piece for the same seed', () => {
    const created = run(createGame(2));
    const first = run(addPlayer(created, PlayerId('p1'), false));
    const second = run(addPlayer(created, PlayerId('p2'), true));
    expect(first.players[0]?.nextPiece).toBe(second.players[0]?.nextPiece);
  });

  it('rejects a duplicate player', () => {
    const created = run(createGame(1));
    const joined = run(addPlayer(created, PlayerId('p1'), false));
    const error = runError(addPlayer(joined, PlayerId('p1'), false));
    expect(error).toBeInstanceOf(PlayerAlreadyInGameError);
    expect(error._tag).toBe('PlayerAlreadyInGameError');
  });

  it('rejects a join after the game has started', () => {
    const started = game({
      state: GameStates.Started,
      players: [player(PlayerId('p1'))],
      board: { width: 20, height: 20, blocks: {}, pieces: {} },
    });
    const error = runError(addPlayer(started, PlayerId('p2'), false));
    expect(error).toBeInstanceOf(WrongPhaseError);
    if (error instanceof WrongPhaseError) {
      expect(error.operation).toBe('addPlayer');
      expect(error.actual).toBe(GameStates.Started);
    }
  });

  it('rejects removing a player who is not in the lobby', () => {
    const created = run(createGame(1));
    const error = runError(removePlayer(created, PlayerId('missing')));
    expect(error).toBeInstanceOf(PlayerStateNotFoundError);
  });

  it('rejects removing a player after the game has started', () => {
    const id = PlayerId('p1');
    const started = game({
      state: GameStates.Started,
      players: [player(id)],
      board: { width: 20, height: 20, blocks: {}, pieces: {} },
    });
    const error = runError(removePlayer(started, id));
    expect(error).toBeInstanceOf(WrongPhaseError);
    if (error instanceof WrongPhaseError) {
      expect(error.operation).toBe('removePlayer');
    }
  });
});

describe('startGame', () => {
  it('rejects a short lobby', () => {
    const created = run(createGame(2));
    const joined = run(addPlayer(created, PlayerId('p1'), false));
    const error = runError(startGame(joined));
    expect(error).toBeInstanceOf(GameNotReadyError);
    if (error instanceof GameNotReadyError) {
      expect(error.expected).toBe(2);
      expect(error.actual).toBe(1);
    }
  });

  it('spawns one piece per player and then rejects a second start', () => {
    const id = PlayerId('p1');
    const created = run(createGame(1));
    const joined = run(addPlayer(created, id, false));
    const started = run(startGame(joined));
    expect(started.state).toBe(GameStates.Started);
    expect(started.board.pieces[id]).toBeDefined();
    const error = runError(startGame(started));
    expect(error).toBeInstanceOf(WrongPhaseError);
    if (error instanceof WrongPhaseError) {
      expect(error.operation).toBe('startGame');
      expect(error.actual).toBe(GameStates.Started);
    }
  });
});

describe('applyMove', () => {
  const id = PlayerId('p1');

  function playing(pieceState: PieceState, blocks: Blocks = {}, width = 10, height = 20): GameState {
    return game({
      state: GameStates.Started,
      players: [player(id, Tetronimoes.O)],
      board: {
        width,
        height,
        blocks,
        pieces: { [id]: pieceState },
      },
    });
  }

  it('translates a piece that does not collide', () => {
    const started = playing(piece(Tetronimoes.I, [0, 0]));
    const move: Move = { posDelta: [1, 0], rotation: 0 };
    const moved = run(applyMove(started, id, move));
    expect(moved.board.pieces[id]?.translation).toEqual([1, 0]);
  });

  it('rejects a sideways move into a wall', () => {
    const started = playing(piece(Tetronimoes.I, [0, 0]));
    const move: Move = { posDelta: [-1, 0], rotation: 0 };
    const error = runError(applyMove(started, id, move));
    expect(error).toBeInstanceOf(MoveRejectedError);
    if (error instanceof MoveRejectedError) {
      expect(error.reason).toBe('blocked');
    }
    expect(started.board.pieces[id]?.translation).toEqual([0, 0]);
  });

  it('rejects a rotation when every kick collides', () => {
    const current = piece(Tetronimoes.T, [4, 4]);
    const occupied = new Set(getPiecePositionMatrix(current).map((position) => serializePosition(position)));
    const blocks: Blocks = {};
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        const position: Position = [x, y];
        const key = serializePosition(position);
        if (occupied.has(key)) continue;
        blocks[key] = block(position, id);
      }
    }
    const started = playing(current, blocks, 20, 20);
    const error = runError(applyMove(started, id, { posDelta: [0, 0], rotation: 1 }));
    expect(error).toBeInstanceOf(MoveRejectedError);
    if (error instanceof MoveRejectedError) {
      expect(error.reason).toBe('kickFailed');
    }
    expect(started.board.pieces[id]?.rotation).toBe(0);
  });

  it('fails when the player has no active piece', () => {
    const started = game({
      state: GameStates.Started,
      players: [player(id)],
      board: { width: 10, height: 20, blocks: {}, pieces: {} },
    });
    const error = runError(applyMove(started, id, { posDelta: [0, 1], rotation: 0 }));
    expect(error).toBeInstanceOf(PieceNotFoundError);
  });

  it('locks the previous cells when a downward move hits the floor and spawns the next piece', () => {
    const resting = piece(Tetronimoes.O, [0, 18]);
    const started = playing(resting);
    const locked = run(applyMove(started, id, { posDelta: [0, 1], rotation: 0 }));
    for (const position of getPiecePositionMatrix(resting)) {
      expect(locked.board.blocks[serializePosition(position)]?.position).toEqual(position);
    }
    expect(locked.board.blocks[serializePosition([1, 20])]).toBeUndefined();
    expect(locked.board.pieces[id]?.translation).not.toEqual([0, 18]);
    expect(locked.state).toBe(GameStates.Started);
  });
});

describe('lockPiece', () => {
  const id = PlayerId('p1');

  it('clears a full row, drops the row above, and scores 10 per block', () => {
    const resting = piece(Tetronimoes.I, [0, 0]);
    const matrix = getPiecePositionMatrix(resting);
    const above: Position = [0, 0];
    const started = game({
      state: GameStates.Started,
      players: [player(id, Tetronimoes.O)],
      playerCount: 1,
      board: {
        width: 4,
        height: 20,
        blocks: { [serializePosition(above)]: block(above, id) },
        pieces: { [id]: resting },
      },
    });
    const locked = run(lockPiece(started, id, matrix));
    expect(locked.board.blocks[serializePosition([0, 1])]).toMatchObject({
      position: [0, 1],
      from: Tetronimoes.I,
      owner: id,
    });
    expect(locked.board.blocks[serializePosition([1, 1])]).toBeUndefined();
    expect(locked.board.blocks[serializePosition(above)]).toBeUndefined();
    expect(locked.score).toBe(40);
    expect(locked.players[0]?.score).toBe(40);
    expect(locked.state).toBe(GameStates.Started);
  });

  it('finishes the game when a locked block is above the board', () => {
    const matrix: PositionQuadruple = [
      [0, -1],
      [1, -1],
      [2, -1],
      [3, -1],
    ];
    const started = game({
      state: GameStates.Started,
      players: [player(id)],
      playerCount: 1,
      board: {
        width: 10,
        height: 20,
        blocks: {},
        pieces: { [id]: piece(Tetronimoes.I, [0, 0]) },
      },
    });
    const locked = run(lockPiece(started, id, matrix));
    expect(locked.state).toBe(GameStates.Completed);
    expect(locked.board.blocks[serializePosition([0, -1])]?.position).toEqual([0, -1]);
  });
});

describe('tick', () => {
  it('rejects a tick before the game has started', () => {
    const created = run(createGame(1));
    const error = runError(tick(created));
    expect(error).toBeInstanceOf(WrongPhaseError);
    if (error instanceof WrongPhaseError) {
      expect(error.operation).toBe('tick');
      expect(error.actual).toBe(GameStates.Created);
    }
  });

  it('stops after the player whose move finishes the game', () => {
    const first = PlayerId('p1');
    const second = PlayerId('p2');
    const obstacle: Position = [1, 1];
    const started = game({
      state: GameStates.Started,
      playerCount: 2,
      players: [player(first), player(second)],
      board: {
        width: 20,
        height: 20,
        blocks: { [serializePosition(obstacle)]: block(obstacle, first) },
        pieces: {
          [first]: piece(Tetronimoes.O, [0, -1]),
          [second]: piece(Tetronimoes.O, [5, 5]),
        },
      },
    });
    const ticked = run(tick(started));
    expect(ticked.state).toBe(GameStates.Completed);
    expect(ticked.board.pieces[second]?.translation).toEqual([5, 5]);
  });
});

describe('finishGame', () => {
  it('completes a live game', () => {
    const started = game({
      state: GameStates.Started,
      players: [player(PlayerId('p1'))],
      board: { width: 20, height: 20, blocks: {}, pieces: {} },
    });
    const finished = run(finishGame(started));
    expect(finished.state).toBe(GameStates.Completed);
  });

  it('rejects finishing a game that has not started', () => {
    const created = run(createGame(1));
    const error = runError(finishGame(created));
    expect(error).toBeInstanceOf(WrongPhaseError);
    if (error instanceof WrongPhaseError) {
      expect(error.operation).toBe('finishGame');
      expect(error.actual).toBe(GameStates.Created);
    }
  });
});
