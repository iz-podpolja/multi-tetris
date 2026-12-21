import type { BoardBlock, GameStates, PieceState, PlayerState } from 'game-logic';

export type VisibleCell = BoardBlock | null;

export type GameStateDto = {
  gameId: string;
  createdAt: number;
  state: GameStates;
  playerCount: number;
  score: number;
  level: number;
  linesCleared: number;
  players: Array<PlayerState>;
  visibleCells: Array<VisibleCell>;
  overflowBlocks: Array<BoardBlock>;
  pieces: Array<{ playerId: PlayerState['id']; piece: PieceState }>;
};

export type PlayerStateDto = {
  gameId: string;
  createdAt: number;
  player: PlayerState;
  piece: PieceState | undefined;
};

export type SnapshotMeta = {
  gameId: string;
  createdAt: number;
};
