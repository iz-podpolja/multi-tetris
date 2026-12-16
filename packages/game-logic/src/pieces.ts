import { type Piece, Tetronimoes } from './types';

// Each shape is defined as a Quadruple<Position>, using [x,y] coordinates relative to a reference origin.
// For each Tetronimo, we list its 4 rotations (0: spawn, 1: right/clockwise, 2: 180, 3: left/counterclockwise).
// All rotations use classic Tetris SRS reference.

type PiecesTemplate = {
  [key in Tetronimoes]: Piece;
};

const pieces: PiecesTemplate = {
  [Tetronimoes.I]: {
    type: Tetronimoes.I,
    origin: [1.5, 1.5], // SRS: middle between second and third cell of the four-block I
    rotations: [
      // 0 - Spawn
      [
        [0, 1],
        [1, 1],
        [2, 1],
        [3, 1],
      ],
      // 1 - R
      [
        [2, 0],
        [2, 1],
        [2, 2],
        [2, 3],
      ],
      // 2 - 180
      [
        [0, 2],
        [1, 2],
        [2, 2],
        [3, 2],
      ],
      // 3 - L (Counterclockwise)
      [
        [1, 0],
        [1, 1],
        [1, 2],
        [1, 3],
      ],
    ],
  },
  [Tetronimoes.J]: {
    type: Tetronimoes.J,
    origin: [1, 1], // SRS J center of rotation
    rotations: [
      // 0 - Spawn
      [
        [0, 0],
        [0, 1],
        [1, 1],
        [2, 1],
      ],
      // 1 - R
      [
        [1, 0],
        [2, 0],
        [1, 1],
        [1, 2],
      ],
      // 2 - 180
      [
        [0, 1],
        [1, 1],
        [2, 1],
        [2, 2],
      ],
      // 3 - L
      [
        [1, 0],
        [1, 1],
        [0, 2],
        [1, 2],
      ],
    ],
  },
  [Tetronimoes.L]: {
    type: Tetronimoes.L,
    origin: [1, 1], // SRS L center of rotation
    rotations: [
      // 0 - Spawn
      [
        [2, 0],
        [0, 1],
        [1, 1],
        [2, 1],
      ],
      // 1 - R
      [
        [1, 0],
        [1, 1],
        [1, 2],
        [2, 2],
      ],
      // 2 - 180
      [
        [0, 1],
        [1, 1],
        [2, 1],
        [0, 2],
      ],
      // 3 - L
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [1, 2],
      ],
    ],
  },
  [Tetronimoes.O]: {
    type: Tetronimoes.O,
    origin: [1.5, 0.5], // SRS O origin (center of the 4 cells)
    rotations: [
      [
        [1, 0],
        [2, 0],
        [1, 1],
        [2, 1],
      ],
      [
        [1, 0],
        [2, 0],
        [1, 1],
        [2, 1],
      ],
      [
        [1, 0],
        [2, 0],
        [1, 1],
        [2, 1],
      ],
      [
        [1, 0],
        [2, 0],
        [1, 1],
        [2, 1],
      ],
    ],
  },
  [Tetronimoes.S]: {
    type: Tetronimoes.S,
    origin: [1, 1], // SRS S center of rotation
    rotations: [
      // 0 - Spawn
      [
        [1, 1],
        [2, 1],
        [0, 2],
        [1, 2],
      ],
      // 1 - R
      [
        [1, 0],
        [1, 1],
        [2, 1],
        [2, 2],
      ],
      // 2 - 180
      [
        [1, 1],
        [2, 1],
        [0, 2],
        [1, 2],
      ],
      // 3 - L
      [
        [1, 0],
        [1, 1],
        [2, 1],
        [2, 2],
      ],
    ],
  },
  [Tetronimoes.T]: {
    type: Tetronimoes.T,
    origin: [1, 1], // SRS T center of rotation
    rotations: [
      // 0 - Spawn
      [
        [1, 0],
        [0, 1],
        [1, 1],
        [2, 1],
      ],
      // 1 - R
      [
        [1, 0],
        [1, 1],
        [2, 1],
        [1, 2],
      ],
      // 2 - 180
      [
        [0, 1],
        [1, 1],
        [2, 1],
        [1, 2],
      ],
      // 3 - L
      [
        [1, 0],
        [0, 1],
        [1, 1],
        [1, 2],
      ],
    ],
  },
  [Tetronimoes.Z]: {
    type: Tetronimoes.Z,
    origin: [1, 1], // SRS Z center of rotation
    rotations: [
      // 0 - Spawn
      [
        [0, 1],
        [1, 1],
        [1, 2],
        [2, 2],
      ],
      // 1 - R
      [
        [2, 0],
        [1, 1],
        [2, 1],
        [1, 2],
      ],
      // 2 - 180
      [
        [0, 1],
        [1, 1],
        [1, 2],
        [2, 2],
      ],
      // 3 - L
      [
        [2, 0],
        [1, 1],
        [2, 1],
        [1, 2],
      ],
    ],
  },
};

export default pieces;
