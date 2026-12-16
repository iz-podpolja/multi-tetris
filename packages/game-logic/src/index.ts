import type { PositionQuadruple, Rotation, RotationDirection } from './types';
import type { Position, Tetronimoes } from './types';

export enum CellValues {
  Empty = 0,
  Occupied = 1,
  OccupiedByPlayer = 2,
}

export enum GameStates {
  Created = 'CREATED',
  Started = 'STARTED',
  Completed = 'COMPLETED',
}

type BoardState = {
  width: number;
  height: number;
  cells: Record<`${number},${number}`, CellState>;
};

type CellState = Position & {
  value: CellValues;
  playerId?: string;
};

type GameState = {
  players: Array<PlayerState>;
  playerCount: number;
  state: GameStates;
  board: BoardState;
  score: number;
};

type PieceState = {
  origin: Position;
  rotation: Rotation;
  type: Tetronimoes;
};

type PlayerState = {
  id: string;
  name: string;
  piece: PieceState;
  next: Tetronimoes;
  score: number;
  ai: boolean;
};

function getRotationDirection(
  current: Rotation,
  next: Rotation,
): RotationDirection {
  const diff = next - current;
  if (diff === -1 || diff === 3) return -1;
  return 1;
}

function getPieceCoordinates(piece: PieceState): PositionQuadruple {
  const {
    origin: { x: originX, y: originY },
    rotation,
    type,
  } = piece;
  const cells: PositionQuadruple = [] as PositionQuadruple;
  return cells;
}

export function isColliding(
  board: BoardState,
  piece: PieceState,
  playerId: string,
) {
  const { x: originX, y: originY } = piece;
  const { cells } = board;
  return (
    !cells[`${x},${y}`]?.value || cells[`${x},${y}`]?.playerId === playerId
  );
}
