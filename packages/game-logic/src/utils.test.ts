import { describe, expect, it } from 'vitest';
import { Tetronimoes } from './types';

describe('utils', () => {
  it('should be able to rotate a piece', () => {
    const piece = {
      type: Tetronimoes.I,
      origin: [1, 1],
      rotations: [
        [
          [0, 1],
          [1, 1],
          [2, 1],
          [3, 1],
        ],
      ],
    };
    const rotatedPiece = rotateP(piece, 1);
    expect(rotatedPiece).toEqual({
      type: Tetronimoes.I,
      origin: [1, 1],
      rotations: [
        [
          [0, 1],
          [1, 1],
          [2, 1],
          [3, 1],
        ],
      ],
    });
  });
});
