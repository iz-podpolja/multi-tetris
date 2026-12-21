import { Tetronimoes } from 'game-logic';

export const PIECE_COLORS: Record<Tetronimoes, string> = {
  [Tetronimoes.I]: '#00f0f0',
  [Tetronimoes.O]: '#f0f000',
  [Tetronimoes.T]: '#a000f0',
  [Tetronimoes.S]: '#00f000',
  [Tetronimoes.Z]: '#f00000',
  [Tetronimoes.J]: '#0000f0',
  [Tetronimoes.L]: '#f0a000',
};
