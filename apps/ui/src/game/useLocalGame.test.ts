import { act, renderHook } from '@testing-library/react';
import { GameStates, gravityIntervalMs, type PieceState } from 'game-logic';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_PLAYER_ID } from './session';
import { type LocalGame, SHIFT_REPEAT_MS, SOFT_DROP_REPEAT_MS, useLocalGame } from './useLocalGame';

function press(code: string, repeat = false) {
  window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, repeat }));
}

function release(code: string) {
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
}

function activePiece(game: LocalGame): PieceState {
  const piece = game.gameState?.board.pieces[LOCAL_PLAYER_ID];
  expect(piece).toBeDefined();
  if (!piece) {
    throw new Error('expected an active piece');
  }
  return piece;
}

describe('useLocalGame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts a one-player game', () => {
    const { result } = renderHook(() => useLocalGame());
    expect(result.current.gameState?.state).toBe(GameStates.Started);
    expect(result.current.gameState?.playerCount).toBe(1);
    expect(result.current.completed).toBe(false);
    expect(result.current.nextPiece).toBeDefined();
    expect(activePiece(result.current)).toBeDefined();
  });

  it('moves left and repeats while the key is held', () => {
    const { result } = renderHook(() => useLocalGame());
    const startX = activePiece(result.current).translation[0];

    act(() => {
      press('ArrowLeft');
    });
    expect(activePiece(result.current).translation[0]).toBe(startX - 1);

    act(() => {
      vi.advanceTimersByTime(SHIFT_REPEAT_MS);
    });
    expect(activePiece(result.current).translation[0]).toBe(startX - 2);

    act(() => {
      release('ArrowLeft');
      vi.advanceTimersByTime(SHIFT_REPEAT_MS);
    });
    expect(activePiece(result.current).translation[0]).toBe(startX - 2);
  });

  it('rotates once per press', () => {
    const { result } = renderHook(() => useLocalGame());
    const startRotation = activePiece(result.current).rotation;

    act(() => {
      press('ArrowUp', true);
    });
    expect(activePiece(result.current).rotation).toBe(startRotation);

    act(() => {
      press('KeyZ');
    });
    expect(activePiece(result.current).rotation).toBe((startRotation + 3) % 4);
  });

  it('soft-drops on a timer while Down is held', () => {
    const { result } = renderHook(() => useLocalGame());
    const startY = activePiece(result.current).translation[1];

    act(() => {
      press('ArrowDown');
      vi.advanceTimersByTime(SOFT_DROP_REPEAT_MS);
    });
    expect(activePiece(result.current).translation[1]).toBe(startY + 2);

    act(() => {
      release('ArrowDown');
    });
  });

  it('drops the piece on the gravity interval', () => {
    const { result } = renderHook(() => useLocalGame());
    const startY = activePiece(result.current).translation[1];

    act(() => {
      vi.advanceTimersByTime(gravityIntervalMs(1));
    });
    expect(activePiece(result.current).translation[1]).toBe(startY + 1);
  });

  it('restarts with a fresh started game', () => {
    const { result } = renderHook(() => useLocalGame());
    const first = result.current.gameState;

    act(() => {
      press('KeyR');
    });
    expect(result.current.gameState).not.toBe(first);
    expect(result.current.gameState?.state).toBe(GameStates.Started);
    expect(result.current.gameState?.score).toBe(0);
    expect(result.current.completed).toBe(false);
  });
});
