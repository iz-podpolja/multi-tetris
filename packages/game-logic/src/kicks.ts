import type { Quintuple } from './types';
import { type Position, type Quadruple, type Rotation, type RotationDirection, Tetronimoes } from './types';

type Kicks = Quintuple<Position>;

const ZeroRotationNegativeKick: Kicks = [
  [0, 0],
  [1, 0],
  [1, -1],
  [0, 2],
  [1, 2],
];

const ZeroRotationPositiveKick: Kicks = [
  [0, 0],
  [-1, 0],
  [-1, -1],
  [0, 2],
  [-1, 2],
];

const OneRotationNegativeKick: Kicks = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, -2],
  [1, -2],
];

const OneRotationPositiveKick: Kicks = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, -2],
  [1, -2],
];

const TwoRotationNegativeKick: Kicks = [
  [0, 0],
  [-1, 0],
  [-1, -1],
  [0, 2],
  [-1, 2],
];

const TwoRotationPositiveKick: Kicks = [
  [0, 0],
  [1, 0],
  [1, -1],
  [0, 2],
  [1, 2],
];

const ThreeRotationNegativeKick: Kicks = [
  [0, 0],
  [-1, 0],
  [-1, 1],
  [0, -2],
  [-1, -2],
];

const ThreeRotationPositiveKick: Kicks = [
  [0, 0],
  [-1, 0],
  [-1, 1],
  [0, -2],
  [-1, -2],
];

type KicksMap = {
  [Tetronimoes.I]: Quadruple<{
    [key in RotationDirection]: Kicks;
  }>;
} & {
  default: Quadruple<{
    [key in RotationDirection]: Kicks;
  }>;
};
const kicks: KicksMap = {
  default: [
    {
      [1]: ZeroRotationPositiveKick,
      [-1]: ZeroRotationNegativeKick,
    },
    {
      [1]: OneRotationPositiveKick,
      [-1]: OneRotationNegativeKick,
    },
    {
      [1]: TwoRotationPositiveKick,
      [-1]: TwoRotationNegativeKick,
    },
    {
      [1]: ThreeRotationPositiveKick,
      [-1]: ThreeRotationNegativeKick,
    },
  ],
  [Tetronimoes.I]: [
    {
      [-1]: [
        [0, 0],
        [-1, 0],
        [2, 0],
        [-1, -2],
        [2, 1],
      ],

      [1]: [
        [0, 0],
        [-2, 0],
        [1, 0],
        [-2, 1],
        [1, -2],
      ],
    },
    {
      [-1]: [
        [0, 0],
        [2, 0],
        [-1, 0],
        [2, -1],
        [-1, 2],
      ],
      [1]: [
        [0, 0],
        [-1, 0],
        [2, 0],
        [-1, -2],
        [2, 1],
      ],
    },
    {
      [-1]: [
        [0, 0],
        [1, 0],
        [-2, 0],
        [1, 2],
        [-2, -1],
      ],
      [1]: [
        [0, 0],
        [2, 0],
        [-1, 0],
        [2, -1],
        [-1, 2],
      ],
    },
    {
      [-1]: [
        [0, 0],
        [-2, 0],
        [1, 0],
        [-2, 1],
        [1, -2],
      ],
      [1]: [
        [0, 0],
        [1, 0],
        [-2, 0],
        [1, 2],
        [-2, -1],
      ],
    },
  ],
};

export default function getKicks(
  tetronimo: Tetronimoes,
  rotation: Rotation,
  direction: RotationDirection,
): Kicks | undefined {
  if (tetronimo === Tetronimoes.O) return undefined;
  const key = tetronimo === Tetronimoes.I ? tetronimo : 'default';
  return kicks[key][rotation][direction];
}
