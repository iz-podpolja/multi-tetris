import { Effect, Schema } from "effect";
import getKicks from "./kicks";
import pieces from "./pieces";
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
} from "./types";

export function assert(value: boolean, message: string): asserts value {
      if (!value) {
            throw new Error(message);
      }
}

class PlayerStateNotFoundError extends Schema.TaggedError<PlayerStateNotFoundError>()("PlayerStateNotFoundError", {
      playerId: Schema.fromBrand(PlayerId)(Schema.String),
}) {}

export function createGame(playerCount: number) {
      return Effect.succeed<GameState>({
            players: [],
            playerCount,
            state: GameStates.Created,
            board: {
                  width: 20 * playerCount,
                  height: 20,
                  blocks: {},
                  pieces: {},
            },
            score: 0,
      });
}

export function addPlayer(gameState: GameState, playerId: PlayerId, ai: boolean): GameState {
      const { players } = gameState;
      const nextPiece = getRandomTetronimo();
      const newPlayers = [...players, { id: playerId, name: playerId, score: 0, ai, nextPiece }];
      return deepMerge(gameState, {
            players: newPlayers,
      });
}

export function removePlayer(gameState: GameState, playerId: PlayerId): GameState {
      const { players } = gameState;
      const newPlayers = players.filter((player) => player.id !== playerId);
      return deepMerge(gameState, {
            players: newPlayers,
      });
}

export function startGame(gameState: GameState): GameState {
      const { players, playerCount } = gameState;
      if (players.length !== playerCount) {
            return gameState;
      }
      return deepMerge(gameState, {
            state: GameStates.Started,
      });
}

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
      let newTranslation = current.translation;
      if (translationIsDifferent) {
            newTranslation = current.translation.map(
                  (coord, index) => coord + nextTranslationDelta[index as 0 | 1],
            ) as Position;
      }

      return deepMerge(current, {
            translation: newTranslation,
            rotation: nextRotation,
      });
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
      const [x, y] = serializedPosition.split(",").map(Number);
      assert(x !== undefined && y !== undefined && !Number.isNaN(x) && !Number.isNaN(y), "Invalid serialized position");
      return [x, y] as Position;
}

export function entriesOf<K extends string | number | symbol, T>(obj: Record<K, T>): Array<[K, T]> {
      return Object.entries(obj) as Array<[K, T]>;
}

export function piecesToBlocks(
      boardState: BoardState,
      playerIdToSkip: PlayerId | undefined,
): Record<SerializedPosition, BoardBlock | undefined> {
      const { pieces } = boardState;
      const blocks: Blocks = {};
      for (const [playerId, pieceState] of entriesOf(pieces)) {
            if (playerId === playerIdToSkip) {
                  continue;
            }
            const blocksFromPiece = getBoardBlocksFromPieceState(pieceState, playerId);
            for (const block of blocksFromPiece) {
                  blocks[serializePosition(block.position)] = deepMerge(block, {
                        owner: playerId,
                  });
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
function getRandomTetronimo() {
      const randomIndex = Math.floor(Math.random() * tetronimoes.length);
      const randomTetronimo = tetronimoes[randomIndex];
      if (randomTetronimo === undefined) {
            return Effect.die(new RangeError(`Tetronimo at index ${randomIndex} is undefined`));
      }
      return Effect.succeed(randomTetronimo);
}

const getPlayerStateAndIndex = (gameState: GameState, playerId: PlayerId) => {
      const { players } = gameState;
      const playerIndex = players.findIndex((player) => player.id === playerId);
      const playerState = players[playerIndex];
      if (playerState === undefined) {
            return Effect.fail(new PlayerStateNotFoundError({ playerId }));
      }
      return Effect.succeed({ playerState, playerIndex });
};

const spawnPiece = Effect.gen(function* (gameState: GameState, playerId: PlayerId) {
  const { board, players } = gameState;
  const { width } = board;
  const { playerState, playerIndex } = yield* getPlayerStateAndIndex(gameState, playerId);
  const xSpawnPos = (width / gameState.playerCount) * (playerIndex + 1);
  const [originX, originY] = pieces[playerState.nextPiece].origin;
  const translation = [Math.round(xSpawnPos - originX), Math.round(originY)];
  const nextPieceState = {
    type: playerState.nextPiece,
    rotation: 0,
    translation,
  };
  const nextPiece = yield* getRandomTetronimo();
  const nextPlayerState: PlayerState = deepMerge(playerState, {
    nextPiece,
  });
  return Effect.succeed(deepMerge(gameState, {
    players: players.map((player) =>
      player.id === playerId ? nextPlayerState : player,
    ),
    board: {
      pieces: {
        [playerId]: nextPieceState,
      } as Record<PlayerId, PieceState>,
    },
  }));
}

function findBlocksToRemove(boardState: BoardState): Array<BoardBlock> {
  const { width, blocks } = boardState;
  const blockRows: Array<Array<BoardBlock>> = [];
  const blocksToRemove: Array<BoardBlock> = [];
  for (const block of Object.values(blocks)) {
    if (!block) continue;
    const [x, y] = block.position;
    if (x < 0 || x >= width) continue;
    if (!blockRows[y]) blockRows[y] = [];
    blockRows[y].push(block);
  }
  for (const blockRow of blockRows) {
    if (blockRow.length !== width) continue;
    blocksToRemove.push(...blockRow);
  }
  return blocksToRemove;
})

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function getPerBlockScore(_gameState: GameState): number {
      return 10;
}

export function isGameOver(boardState: BoardState): boolean {
      return !!Object.values(boardState.blocks).find((block) => (block?.position[1] ?? 0) < 0);
}

export function finishGame(gameState: GameState): GameState {
      return deepMerge(gameState, {
            state: GameStates.Completed,
      });
}

export function lockPiece(gameState: GameState, playerId: PlayerId, matrix: PositionQuadruple) {
      const { board } = gameState;
      const { pieces } = board;
      const { [playerId]: pieceState } = pieces;
      if (!pieceState) return gameState;
      const newBlocks = matrixToBlocks(matrix, pieceState.type, playerId);

      const newGameState = spawnPiece(gameState, playerId);
      newGameState.board.blocks = {
            ...newGameState.board.blocks,
            ...newBlocks,
      };
      const blocksToRemove = findBlocksToRemove(newGameState.board);
      const playerScoresChange: Record<PlayerId, number> = {};
      let totalScoreChange = 0;
      const rowsRemoved = new Set<number>();
      const sortedRows = [...rowsRemoved.values()].sort((a, b) => b - a);
      for (const block of blocksToRemove) {
            rowsRemoved.add(block.position[1]);
            newGameState.board.blocks[serializePosition(block.position)] = undefined;
            const perBlockScore = getPerBlockScore(newGameState);
            totalScoreChange += perBlockScore;
            playerScoresChange[block.owner] = (playerScoresChange[block.owner] || 0) + perBlockScore;
      }
      for (const block of Object.values(newGameState.board.blocks)) {
            if (!block) continue;
            const [x, y] = block.position;
            const shift = sortedRows.findIndex((row) => row > y);
            if (shift !== -1) {
                  newGameState.board.blocks[serializePosition([x, y + shift])] = block;
                  newGameState.board.blocks[serializePosition(block.position)] = undefined;
            }
      }

      newGameState.players = newGameState.players.map((player) =>
            playerScoresChange[player.id]
                  ? {
                          ...player,
                          score: player.score + (playerScoresChange[player.id] ?? 0),
                    }
                  : player,
      );
      newGameState.score += totalScoreChange;
      if (isGameOver(newGameState.board)) {
            return finishGame(newGameState);
      }
      return newGameState;
}

export function tick(gameState: GameState): GameState {
      const { players } = gameState;
      const move: Move = {
            posDelta: [0, 1],
            rotation: 0,
      };
      for (const player of players) {
            gameState = applyMove(gameState, player.id, move);
      }
      return gameState;
}

export function applyMove(gameState: GameState, playerId: PlayerId, move: Move): GameState {
      const { posDelta, rotation } = move;
      const { board } = gameState;
      const pieceState = board.pieces[playerId];
      if (!pieceState) return gameState;
      const newPieceState = getNewPieceState(pieceState, rotation, posDelta);
      const newPieceMatrix = getPiecePositionMatrix(newPieceState);
      const piecesBlocks = piecesToBlocks(board, playerId);
      const { collides, collidesWithBlocks } = isPieceMatrixColliding(
            newPieceMatrix,
            board.blocks,
            piecesBlocks,
            board.width,
            board.height,
      );
      if (!collides) {
            return deepMerge(gameState, {
                  board: {
                        pieces: {
                              [playerId]: newPieceState,
                        },
                  },
            });
      }
      const direction = getRotationDirection(pieceState.rotation, rotation);
      if (!direction) {
            if (collidesWithBlocks) {
                  return lockPiece(gameState, playerId, newPieceMatrix);
            }
            return gameState;
      }
      const kicks = getKicks(newPieceState.type, rotation, direction);
      for (const kick of kicks ?? []) {
            const matrixWithKick = translateMatrix4(newPieceMatrix, kick);
            const { collides } = isPieceMatrixColliding(
                  matrixWithKick,
                  piecesBlocks,
                  board.blocks,
                  board.width,
                  board.height,
            );
            if (!collides) {
                  newPieceState.translation = newPieceState.translation.map(
                        (coord, index) => coord + kick[index as 0 | 1],
                  ) as Position;
                  return deepMerge(gameState, {
                        board: {
                              pieces: {
                                    [playerId]: newPieceState,
                              },
                        },
                  });
            }
      }
      if (collidesWithBlocks) return lockPiece(gameState, playerId, newPieceMatrix);
      return gameState;
}

export function printBoardState(boardState: BoardState): void {
      const { width, height, blocks } = boardState;
      const allBlocks = { ...blocks, ...piecesToBlocks(boardState, undefined) };
      let result = "";
      for (let y = 0; y < height; y++) {
            let row = "";
            for (let x = 0; x < width; x++) {
                  row += allBlocks[serializePosition([x, y])] ? "X" : "0";
            }
            row += "\n";
            result += row;
      }
      console.log(result);
}

type DeepPartial<T> = {
      [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};
function deepMerge<T>(a: T, ...others: DeepPartial<T>[]): T {
      const result = { ...a };
      for (const other of others) {
            for (const [key, value] of Object.entries(other)) {
                  if (typeof value === "object" && value !== null) {
                        result[key as keyof T] = deepMerge(result[key as keyof T] as T[keyof T], value);
                  } else {
                        result[key as keyof T] = value as T[keyof T];
                  }
            }
      }
      return result;
}
