import { Effect, Random, Schema } from 'effect';
import getKicks from './kicks';
import pieces from './pieces';
import {
  type Blocks,
  type BoardBlock,
  type BoardState,
  type GameState,
  GameStates,
  type Move,
  type Piece,
  type PieceState,
  PlayerId,
  type PlayerState,
  type Position,
  type PositionQuadruple,
  type Quadruple,
  type Rotation,
  type RotationDirection,
  type SerializedPosition,
  Tetronimoes,
} from './types';

const phaseOperations = [
  'addPlayer',
  'removePlayer',
  'startGame',
  'applyMove',
  'lockPiece',
  'tick',
  'finishGame',
] as const;
const moveRejectionReasons = ['blocked', 'kickFailed'] as const;
const gameStateLiterals = [GameStates.Created, GameStates.Started, GameStates.Completed] as const;

const PlayerIdField = Schema.fromBrand('PlayerId', PlayerId)(Schema.String);

export class PlayerAlreadyInGameError extends Schema.TaggedError<PlayerAlreadyInGameError>()(
  'PlayerAlreadyInGameError',
  {
    playerId: PlayerIdField,
  },
) {}

export class PlayerStateNotFoundError extends Schema.TaggedError<PlayerStateNotFoundError>()(
  'PlayerStateNotFoundError',
  {
    playerId: PlayerIdField,
  },
) {}

export class GameNotReadyError extends Schema.TaggedError<GameNotReadyError>()('GameNotReadyError', {
  expected: Schema.Number,
  actual: Schema.Number,
}) {}

export class PieceNotFoundError extends Schema.TaggedError<PieceNotFoundError>()('PieceNotFoundError', {
  playerId: PlayerIdField,
}) {}

export class MoveRejectedError extends Schema.TaggedError<MoveRejectedError>()('MoveRejectedError', {
  playerId: PlayerIdField,
  reason: Schema.Literals(moveRejectionReasons),
}) {}

export class WrongPhaseError extends Schema.TaggedError<WrongPhaseError>()('WrongPhaseError', {
  operation: Schema.Literals(phaseOperations),
  actual: Schema.Literals(gameStateLiterals),
}) {}

export class InvalidPlayerCountError extends Schema.TaggedError<InvalidPlayerCountError>()('InvalidPlayerCountError', {
  playerCount: Schema.Number,
  min: Schema.Number,
  max: Schema.Number,
}) {}

export function assert(value: boolean, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}

export const CELLS_PER_PLAYER = 10;
export const BOARD_HEIGHT = 20;
export const MIN_PLAYERS = 1;
export const MAX_PLAYERS = 8;
export const MAX_LEVEL = 15;
export const LINES_PER_LEVEL = 10;

export function gravityIntervalMs(level: number): number {
  const cappedLevel = Math.min(MAX_LEVEL, Math.max(1, level));
  return (0.8 - (cappedLevel - 1) * 0.007) ** (cappedLevel - 1) * 1000;
}

function levelFromLines(linesCleared: number): number {
  return Math.min(MAX_LEVEL, 1 + Math.floor(linesCleared / LINES_PER_LEVEL));
}

export const createGame = Effect.fnUntraced(function* (playerCount: number) {
  if (!Number.isInteger(playerCount) || playerCount < MIN_PLAYERS || playerCount > MAX_PLAYERS) {
    return yield* new InvalidPlayerCountError({ playerCount, min: MIN_PLAYERS, max: MAX_PLAYERS });
  }
  return {
    players: [],
    playerCount,
    state: GameStates.Created,
    board: {
      width: CELLS_PER_PLAYER * playerCount,
      height: BOARD_HEIGHT,
      blocks: {},
      pieces: {},
    },
    score: 0,
    level: 1,
    linesCleared: 0,
  } satisfies GameState;
});

export const addPlayer = Effect.fnUntraced(function* (gameState: GameState, playerId: PlayerId, ai: boolean) {
  if (gameState.state !== GameStates.Created) {
    return yield* new WrongPhaseError({ operation: 'addPlayer', actual: gameState.state });
  }
  if (gameState.players.some((player) => player.id === playerId)) {
    return yield* new PlayerAlreadyInGameError({ playerId });
  }
  const nextPiece = yield* getRandomTetronimo();
  return {
    ...gameState,
    players: [...gameState.players, { id: playerId, name: playerId, score: 0, ai, nextPiece }],
  } satisfies GameState;
});

export const removePlayer = Effect.fnUntraced(function* (gameState: GameState, playerId: PlayerId) {
  if (gameState.state !== GameStates.Created) {
    return yield* new WrongPhaseError({ operation: 'removePlayer', actual: gameState.state });
  }
  if (!gameState.players.some((player) => player.id === playerId)) {
    return yield* new PlayerStateNotFoundError({ playerId });
  }
  return {
    ...gameState,
    players: gameState.players.filter((player) => player.id !== playerId),
  } satisfies GameState;
});

export const startGame = Effect.fnUntraced(function* (gameState: GameState) {
  if (gameState.state !== GameStates.Created) {
    return yield* new WrongPhaseError({ operation: 'startGame', actual: gameState.state });
  }
  if (gameState.players.length !== gameState.playerCount) {
    return yield* new GameNotReadyError({
      expected: gameState.playerCount,
      actual: gameState.players.length,
    });
  }
  let next = gameState;
  for (const player of gameState.players) {
    next = yield* spawnPiece(next, player.id);
  }
  return { ...next, state: GameStates.Started } satisfies GameState;
});

export const finishGame = Effect.fnUntraced(function* (gameState: GameState) {
  if (gameState.state !== GameStates.Started) {
    return yield* new WrongPhaseError({ operation: 'finishGame', actual: gameState.state });
  }
  return { ...gameState, state: GameStates.Completed } satisfies GameState;
});

export function translateMatrix4(matrix: PositionQuadruple, delta: Position): PositionQuadruple {
  return matrix.map(([x, y]) => [x + delta[0], y + delta[1]]) as PositionQuadruple;
}

export function getPieceRotation(piece: Piece, rotation: Rotation): PositionQuadruple {
  return piece.rotations[rotation];
}

export function getNewPieceState(
  current: PieceState,
  nextRotation: Rotation,
  nextTranslationDelta: Position,
): PieceState {
  const rotationIsDifferent = current.rotation !== nextRotation;
  const translationIsDifferent = !!nextTranslationDelta[0] || !!nextTranslationDelta[1];
  if (!rotationIsDifferent && !translationIsDifferent) {
    return current;
  }
  const translation: Position = translationIsDifferent
    ? [current.translation[0] + nextTranslationDelta[0], current.translation[1] + nextTranslationDelta[1]]
    : current.translation;
  return {
    ...current,
    translation,
    rotation: nextRotation,
  };
}

export function getPiecePositionMatrix(pieceState: PieceState): PositionQuadruple {
  const { type, rotation, translation } = pieceState;
  const piece = pieces[type];
  const rotationMatrix = getPieceRotation(piece, rotation);
  return translateMatrix4(rotationMatrix, translation);
}

export function isPieceMatrixColliding(
  matrix: PositionQuadruple,
  blocks: Blocks,
  otherPlayerBlocks: Blocks,
  boardWidth: number,
  boardHeight: number,
) {
  let collidesWithOtherPlayerPieces = false;
  let collidesWithBoardEdges = false;
  let collidesWithBlocks = false;
  for (const position of matrix) {
    const [x, y] = position;
    collidesWithOtherPlayerPieces ||= !!otherPlayerBlocks[serializePosition([x, y])];
    collidesWithBlocks ||= !!blocks[serializePosition([x, y])];
    collidesWithBoardEdges ||= x < 0 || x >= boardWidth || y >= boardHeight;
  }
  return {
    collides: collidesWithOtherPlayerPieces || collidesWithBoardEdges || collidesWithBlocks,
    collidesWithOtherPlayerPieces,
    collidesWithBoardEdges,
    collidesWithBlocks,
  };
}

export function matrixToBlocks(matrix: PositionQuadruple, type: Tetronimoes, owner: PlayerId): Quadruple<BoardBlock> {
  return matrix.map((position) => ({
    position,
    from: type,
    owner,
  })) as Quadruple<BoardBlock>;
}

export function getBoardBlocksFromPieceState(pieceState: PieceState, owner: PlayerId): Quadruple<BoardBlock> {
  const { type } = pieceState;
  const translatedMatrix = getPiecePositionMatrix(pieceState);
  return matrixToBlocks(translatedMatrix, type, owner);
}

export function serializePosition(position: Position): SerializedPosition {
  return `${position[0]},${position[1]}`;
}

export function deserializePosition(serializedPosition: SerializedPosition): Position {
  const [x, y] = serializedPosition.split(',').map(Number);
  assert(x !== undefined && y !== undefined && !Number.isNaN(x) && !Number.isNaN(y), 'Invalid serialized position');
  return [x, y] as Position;
}

export function entriesOf<K extends string | number | symbol, T>(obj: Record<K, T>): Array<[K, T]> {
  return Object.entries(obj) as Array<[K, T]>;
}

export function piecesToBlocks(
  boardState: BoardState,
  playerIdToSkip: PlayerId | undefined,
): Record<SerializedPosition, BoardBlock | undefined> {
  const { pieces: boardPieces } = boardState;
  const blocks: Blocks = {};
  for (const [playerId, pieceState] of entriesOf(boardPieces)) {
    if (playerId === playerIdToSkip || pieceState === undefined) {
      continue;
    }
    const blocksFromPiece = getBoardBlocksFromPieceState(pieceState, playerId);
    for (const block of blocksFromPiece) {
      blocks[serializePosition(block.position)] = { ...block, owner: playerId };
    }
  }
  return blocks;
}

function getRotationDirection(current: Rotation, next: Rotation): RotationDirection | 0 {
  const diff = next - current;
  if (!diff) return 0;
  if (diff === -1 || diff === 3) return -1;
  return 1;
}

const tetronimoes = Object.values(Tetronimoes);

const getRandomTetronimo = Effect.fnUntraced(function* () {
  const randomIndex = yield* Random.nextIntBetween(0, tetronimoes.length, { halfOpen: true });
  const randomTetronimo = tetronimoes[randomIndex];
  if (randomTetronimo === undefined) {
    return yield* Effect.die(new RangeError(`Tetronimo at index ${randomIndex} is undefined`));
  }
  return randomTetronimo;
});

const getPlayerStateAndIndex = Effect.fnUntraced(function* (gameState: GameState, playerId: PlayerId) {
  const { players } = gameState;
  const playerIndex = players.findIndex((player) => player.id === playerId);
  const playerState = players[playerIndex];
  if (playerState === undefined) {
    return yield* new PlayerStateNotFoundError({ playerId });
  }
  return { playerState, playerIndex };
});

const spawnPiece = Effect.fnUntraced(function* (gameState: GameState, playerId: PlayerId) {
  const { board, players } = gameState;
  const { playerState, playerIndex } = yield* getPlayerStateAndIndex(gameState, playerId);
  const xSpawnPos = playerIndex * CELLS_PER_PLAYER + CELLS_PER_PLAYER / 2;
  const [originX, originY] = pieces[playerState.nextPiece].origin;
  const translation: Position = [Math.round(xSpawnPos - originX), Math.round(originY)];
  const spawnProbe: PieceState = {
    type: playerState.nextPiece,
    rotation: 0,
    translation,
  };
  const lowestSpawnCell = Math.max(...getPiecePositionMatrix(spawnProbe).map(([, y]) => y));
  if (lowestSpawnCell >= 0) {
    translation[1] -= lowestSpawnCell + 1;
  }
  const nextPieceState: PieceState = {
    type: playerState.nextPiece,
    rotation: 0,
    translation,
  };
  const nextPiece = yield* getRandomTetronimo();
  const nextPlayerState: PlayerState = { ...playerState, nextPiece };
  return {
    ...gameState,
    players: players.map((player) => (player.id === playerId ? nextPlayerState : player)),
    board: {
      ...board,
      pieces: {
        ...board.pieces,
        [playerId]: nextPieceState,
      },
    },
  } satisfies GameState;
});

function clearLines(blocks: Blocks, width: number): { blocks: Blocks; removed: Array<BoardBlock> } {
  const blockRows: Array<Array<BoardBlock>> = [];
  for (const block of Object.values(blocks)) {
    if (!block) continue;
    const [x, y] = block.position;
    if (x < 0 || x >= width || y < 0) continue;
    const row = blockRows[y] ?? [];
    row.push(block);
    blockRows[y] = row;
  }
  const removed: Array<BoardBlock> = [];
  for (const row of blockRows) {
    if (row === undefined || row.length !== width) continue;
    removed.push(...row);
  }
  const removedKeys = new Set(removed.map((block) => serializePosition(block.position)));
  const clearedRows = [...new Set(removed.map((block) => block.position[1]))].sort((a, b) => b - a);
  const next: Blocks = {};
  for (const block of Object.values(blocks)) {
    if (!block) continue;
    const key = serializePosition(block.position);
    if (removedKeys.has(key)) continue;
    const [x, y] = block.position;
    const shift = clearedRows.filter((row) => row > y).length;
    if (shift === 0) {
      next[key] = block;
      continue;
    }
    const position: Position = [x, y + shift];
    next[serializePosition(position)] = { ...block, position };
  }
  return { blocks: next, removed };
}

function withPiece(gameState: GameState, playerId: PlayerId, pieceState: PieceState): GameState {
  return {
    ...gameState,
    board: {
      ...gameState.board,
      pieces: {
        ...gameState.board.pieces,
        [playerId]: pieceState,
      },
    },
  };
}

export function isGameOver(boardState: BoardState): boolean {
  return !!Object.values(boardState.blocks).find((block) => (block?.position[1] ?? 0) < 0);
}

function withoutPiece(gameState: GameState, playerId: PlayerId): GameState {
  const pieces = { ...gameState.board.pieces };
  delete pieces[playerId];
  return {
    ...gameState,
    board: {
      ...gameState.board,
      pieces,
    },
  };
}

export const lockPiece = Effect.fnUntraced(function* (
  gameState: GameState,
  playerId: PlayerId,
  matrix: PositionQuadruple,
) {
  if (gameState.state !== GameStates.Started) {
    return yield* new WrongPhaseError({ operation: 'lockPiece', actual: gameState.state });
  }
  const pieceState = gameState.board.pieces[playerId];
  if (!pieceState) {
    return yield* new PieceNotFoundError({ playerId });
  }
  const placed: Blocks = { ...gameState.board.blocks };
  for (const block of matrixToBlocks(matrix, pieceState.type, playerId)) {
    placed[serializePosition(block.position)] = block;
  }
  const { blocks, removed } = clearLines(placed, gameState.board.width);
  const clearedRows = new Set(removed.map((block) => block.position[1])).size;
  const linesCleared = gameState.linesCleared + clearedRows;
  const earned = new Map<PlayerId, number>();
  for (const block of removed) {
    earned.set(block.owner, (earned.get(block.owner) ?? 0) + 10);
  }
  const locked = withoutPiece(
    {
      ...gameState,
      score: gameState.score + removed.length * 10,
      linesCleared,
      level: levelFromLines(linesCleared),
      players: gameState.players.map((player) => {
        const gain = earned.get(player.id) ?? 0;
        return gain === 0 ? player : { ...player, score: player.score + gain };
      }),
      board: {
        ...gameState.board,
        blocks,
      },
    },
    playerId,
  );
  if (isGameOver(locked.board)) {
    return yield* finishGame(locked);
  }
  return yield* spawnPiece(locked, playerId);
});

export const applyMove = Effect.fnUntraced(function* (gameState: GameState, playerId: PlayerId, move: Move) {
  if (gameState.state !== GameStates.Started) {
    return yield* new WrongPhaseError({ operation: 'applyMove', actual: gameState.state });
  }
  const { posDelta, rotation } = move;
  const { board } = gameState;
  const pieceState = board.pieces[playerId];
  if (!pieceState) {
    return yield* new PieceNotFoundError({ playerId });
  }
  const newPieceState = getNewPieceState(pieceState, rotation, posDelta);
  const newPieceMatrix = getPiecePositionMatrix(newPieceState);
  const otherPieces = piecesToBlocks(board, playerId);
  const collision = isPieceMatrixColliding(newPieceMatrix, board.blocks, otherPieces, board.width, board.height);
  if (!collision.collides) {
    return withPiece(gameState, playerId, newPieceState);
  }
  const direction = getRotationDirection(pieceState.rotation, rotation);
  if (direction !== 0) {
    const kicks = getKicks(newPieceState.type, rotation, direction);
    for (const kick of kicks ?? []) {
      const matrixWithKick = translateMatrix4(newPieceMatrix, kick);
      const kicked = isPieceMatrixColliding(matrixWithKick, board.blocks, otherPieces, board.width, board.height);
      if (!kicked.collides) {
        const translation: Position = [newPieceState.translation[0] + kick[0], newPieceState.translation[1] + kick[1]];
        return withPiece(gameState, playerId, { ...newPieceState, translation });
      }
    }
    return yield* new MoveRejectedError({ playerId, reason: 'kickFailed' });
  }
  if (posDelta[1] > 0) {
    return yield* lockPiece(gameState, playerId, getPiecePositionMatrix(pieceState));
  }
  return yield* new MoveRejectedError({ playerId, reason: 'blocked' });
});

export const tick = Effect.fnUntraced(function* (gameState: GameState) {
  if (gameState.state !== GameStates.Started) {
    return yield* new WrongPhaseError({ operation: 'tick', actual: gameState.state });
  }
  let next = gameState;
  for (const player of gameState.players) {
    const pieceState = next.board.pieces[player.id];
    const move: Move = {
      posDelta: [0, 1],
      rotation: pieceState?.rotation ?? 0,
    };
    next = yield* applyMove(next, player.id, move);
    if (next.state === GameStates.Completed) {
      return next;
    }
  }
  return next;
});

declare const console: {
  log(message?: unknown, ...optionalParams: Array<unknown>): void;
};

export function printBoardState(boardState: BoardState): void {
  const { width, height, blocks } = boardState;
  const allBlocks = { ...blocks, ...piecesToBlocks(boardState, undefined) };
  let result = '';
  for (let y = 0; y < height; y++) {
    let row = '';
    for (let x = 0; x < width; x++) {
      row += allBlocks[serializePosition([x, y])] ? 'X' : '0';
    }
    row += '\n';
    result += row;
  }
  console.log(result);
}
