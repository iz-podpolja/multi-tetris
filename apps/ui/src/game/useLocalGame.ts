'use client';

import { type GameState, GameStates, gravityIntervalMs, type Tetronimoes } from 'game-logic';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createLocalGame,
  currentRotation,
  LOCAL_PLAYER_ID,
  rotateClockwise,
  rotateCounterclockwise,
  tryApplyMove,
  tryTick,
} from './session';

export const SHIFT_REPEAT_MS = 80;
export const SOFT_DROP_REPEAT_MS = 50;

export type LocalGame = {
  gameState: GameState | null;
  nextPiece: Tetronimoes | undefined;
  completed: boolean;
  restart: () => void;
};

export function useLocalGame(): LocalGame {
  const [gameState, setGameState] = useState<GameState | null>(null);
  const gameStateRef = useRef<GameState | null>(null);
  const shiftTimer = useRef<number | null>(null);
  const dropTimer = useRef<number | null>(null);
  const level = gameState?.level ?? 1;
  const phase = gameState?.state;

  const commit = useCallback((next: GameState) => {
    gameStateRef.current = next;
    setGameState(next);
  }, []);

  const restart = useCallback(() => {
    commit(createLocalGame());
  }, [commit]);

  useEffect(() => {
    restart();
  }, [restart]);

  useEffect(() => {
    if (phase !== GameStates.Started) {
      return;
    }
    const interval = window.setInterval(() => {
      const current = gameStateRef.current;
      if (!current || current.state !== GameStates.Started) return;
      commit(tryTick(current));
    }, gravityIntervalMs(level));
    return () => window.clearInterval(interval);
  }, [commit, level, phase]);

  useEffect(() => {
    const clearShift = () => {
      if (shiftTimer.current !== null) {
        window.clearInterval(shiftTimer.current);
        shiftTimer.current = null;
      }
    };
    const clearDrop = () => {
      if (dropTimer.current !== null) {
        window.clearInterval(dropTimer.current);
        dropTimer.current = null;
      }
    };

    const applyCurrentMove = (posDelta: [number, number], rotation?: number) => {
      const current = gameStateRef.current;
      if (!current || current.state !== GameStates.Started) return;
      const nextRotation = (rotation ?? currentRotation(current)) as ReturnType<typeof currentRotation>;
      commit(tryApplyMove(current, { posDelta, rotation: nextRotation }));
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'KeyR') {
        event.preventDefault();
        restart();
        return;
      }
      const current = gameStateRef.current;
      if (!current || current.state !== GameStates.Started) return;

      if (event.code === 'ArrowLeft') {
        event.preventDefault();
        if (event.repeat) return;
        applyCurrentMove([-1, 0]);
        clearShift();
        shiftTimer.current = window.setInterval(() => applyCurrentMove([-1, 0]), SHIFT_REPEAT_MS);
        return;
      }
      if (event.code === 'ArrowRight') {
        event.preventDefault();
        if (event.repeat) return;
        applyCurrentMove([1, 0]);
        clearShift();
        shiftTimer.current = window.setInterval(() => applyCurrentMove([1, 0]), SHIFT_REPEAT_MS);
        return;
      }
      if (event.code === 'ArrowDown') {
        event.preventDefault();
        if (event.repeat) return;
        applyCurrentMove([0, 1]);
        clearDrop();
        dropTimer.current = window.setInterval(() => applyCurrentMove([0, 1]), SOFT_DROP_REPEAT_MS);
        return;
      }
      if (event.code === 'ArrowUp' || event.code === 'KeyX') {
        event.preventDefault();
        if (event.repeat) return;
        applyCurrentMove([0, 0], rotateClockwise(currentRotation(current)));
        return;
      }
      if (event.code === 'KeyZ') {
        event.preventDefault();
        if (event.repeat) return;
        applyCurrentMove([0, 0], rotateCounterclockwise(currentRotation(current)));
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
        clearShift();
      }
      if (event.code === 'ArrowDown') {
        clearDrop();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      clearShift();
      clearDrop();
    };
  }, [commit, restart]);

  return {
    gameState,
    nextPiece: gameState?.players.find((player) => player.id === LOCAL_PLAYER_ID)?.nextPiece,
    completed: gameState?.state === GameStates.Completed,
    restart,
  };
}
