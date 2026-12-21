import { Effect } from 'effect';
import {
  type Blocks,
  BOARD_HEIGHT,
  type BoardBlock,
  CELLS_PER_PLAYER,
  type GameState,
  MAX_PLAYERS,
  MIN_PLAYERS,
  type PieceState,
  type PlayerId,
  type PlayerState,
  serializePosition,
} from 'game-logic';
import { ProtocolEncodeError } from './errors';
import type { GameStateDto, PlayerStateDto, SnapshotMeta, VisibleCell } from './types';

function visibleIndex(x: number, y: number, width: number): number {
  return y * width + x;
}

export function toGameStateDto(game: GameState, meta: SnapshotMeta): Effect.Effect<GameStateDto, ProtocolEncodeError> {
  return Effect.gen(function* () {
    if (
      !Number.isInteger(game.playerCount) ||
      game.playerCount < MIN_PLAYERS ||
      game.playerCount > MAX_PLAYERS ||
      game.board.width !== CELLS_PER_PLAYER * game.playerCount ||
      game.board.height !== BOARD_HEIGHT
    ) {
      return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
    }

    const visibleCells: Array<VisibleCell> = Array.from({ length: game.board.width * BOARD_HEIGHT }, () => null);
    const overflowBlocks: Array<BoardBlock> = [];
    for (const block of Object.values(game.board.blocks)) {
      if (!block) {
        continue;
      }
      const [x, y] = block.position;
      if (x < 0 || x >= game.board.width) {
        return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
      }
      if (y < 0) {
        overflowBlocks.push(block);
        continue;
      }
      if (y >= BOARD_HEIGHT) {
        return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
      }
      visibleCells[visibleIndex(x, y, game.board.width)] = block;
    }

    const pieces: GameStateDto['pieces'] = [];
    for (const player of game.players) {
      const piece = game.board.pieces[player.id];
      if (piece !== undefined) {
        pieces.push({ playerId: player.id, piece });
      }
    }

    return {
      gameId: meta.gameId,
      createdAt: meta.createdAt,
      state: game.state,
      playerCount: game.playerCount,
      score: game.score,
      level: game.level,
      linesCleared: game.linesCleared,
      players: game.players,
      visibleCells,
      overflowBlocks,
      pieces,
    };
  });
}

export function fromGameStateDto(dto: GameStateDto): GameState {
  const width = CELLS_PER_PLAYER * dto.playerCount;
  const blocks: Blocks = {};
  for (const cell of dto.visibleCells) {
    if (cell) {
      blocks[serializePosition(cell.position)] = cell;
    }
  }
  for (const block of dto.overflowBlocks) {
    blocks[serializePosition(block.position)] = block;
  }
  const pieces: Record<PlayerId, PieceState> = {};
  for (const entry of dto.pieces) {
    pieces[entry.playerId] = entry.piece;
  }
  return {
    players: dto.players,
    playerCount: dto.playerCount,
    state: dto.state,
    board: {
      width,
      height: BOARD_HEIGHT,
      blocks,
      pieces,
    },
    score: dto.score,
    level: dto.level,
    linesCleared: dto.linesCleared,
  };
}

export function toPlayerStateDto(
  player: PlayerState,
  piece: PieceState | undefined,
  meta: SnapshotMeta,
): PlayerStateDto {
  return {
    gameId: meta.gameId,
    createdAt: meta.createdAt,
    player,
    piece,
  };
}

export function fromPlayerStateDto(dto: PlayerStateDto): {
  gameId: string;
  createdAt: number;
  player: PlayerState;
  piece: PieceState | undefined;
} {
  return {
    gameId: dto.gameId,
    createdAt: dto.createdAt,
    player: dto.player,
    piece: dto.piece,
  };
}
