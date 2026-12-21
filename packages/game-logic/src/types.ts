import { Brand } from 'effect';

export type Position = [x: number, y: number];
export type SerializedPosition = `${number},${number}`;
export type PlayerId = string & Brand.Brand<'PlayerId'>;
export const PlayerId = Brand.nominal<PlayerId>();

export const GameStates = {
  Created: 'CREATED',
  Started: 'STARTED',
  Completed: 'COMPLETED',
} as const;
export type GameStates = (typeof GameStates)[keyof typeof GameStates];
export type PlayerState = {
  id: PlayerId;
  name: string;
  nextPiece: Tetronimoes;
  score: number;
  ai: boolean;
};

export type Rotation = 0 | 1 | 2 | 3;
export type RotationDirection = -1 | 1;

type FixedLengthArray<T, L extends number> = L extends L ? (number extends L ? T[] : _TupleOf<T, L, []>) : never;
type _TupleOf<T, L extends number, R extends unknown[]> = R['length'] extends L ? R : _TupleOf<T, L, [T, ...R]>;

export type Quadruple<T> = FixedLengthArray<T, 4>;
export type Quintuple<T> = FixedLengthArray<T, 5>;

export type PositionQuadruple = Quadruple<Position>;
export type Blocks = Record<SerializedPosition, BoardBlock | undefined>;

export const Tetronimoes = {
  I: 'i',
  J: 'j',
  L: 'l',
  O: 'o',
  S: 's',
  T: 't',
  Z: 'z',
} as const;
export type Tetronimoes = (typeof Tetronimoes)[keyof typeof Tetronimoes];

export type BoardBlock = {
  position: Position;
  from: Tetronimoes;
  owner: PlayerId;
};

export type Move = {
  posDelta: Position;
  rotation: Rotation;
};

export type PieceState = {
  type: Tetronimoes;
  rotation: Rotation;
  translation: Position;
};

export type BoardState = {
  width: number;
  height: number;
  blocks: Blocks;
  pieces: Record<PlayerId, PieceState>;
};

export type GameState = {
  players: Array<PlayerState>;
  playerCount: number;
  state: GameStates;
  board: BoardState;
  score: number;
  level: number;
  linesCleared: number;
};

export type Piece = {
  type: Tetronimoes;
  rotations: Quadruple<PositionQuadruple>;
  origin: Position;
};
