'use client';

import { BoardScene, NextPieceScene } from '../../game/BoardScene';
import { useLocalGame } from '../../game/useLocalGame';

export default function GamePage() {
  const { gameState, nextPiece, completed, restart } = useLocalGame();

  return (
    <main className="flex min-h-screen items-center justify-center gap-8 bg-neutral-950 p-6 text-neutral-100">
      <section className="h-[640px] w-[320px] overflow-hidden rounded border border-neutral-700 bg-[#1f2937]">
        {gameState ? <BoardScene board={gameState.board} /> : null}
      </section>
      <aside className="flex w-48 flex-col gap-4">
        <h1 className="text-2xl font-semibold">Multi Tetris</h1>
        <p>Score: {gameState?.score ?? 0}</p>
        <p>Level: {gameState?.level ?? 1}</p>
        <p>Lines: {gameState?.linesCleared ?? 0}</p>
        <div>
          <p className="mb-2">Next</p>
          <div className="h-28 w-28 overflow-hidden rounded border border-neutral-700">
            {nextPiece ? <NextPieceScene type={nextPiece} /> : null}
          </div>
        </div>
        <p className="text-sm text-neutral-400">
          Arrows move, Up/X rotate clockwise, Z rotate counterclockwise, R restart.
        </p>
        {completed ? (
          <div className="rounded border border-neutral-600 p-3">
            <p className="mb-2 font-medium">Game over</p>
            <button type="button" className="rounded bg-neutral-100 px-3 py-1 text-neutral-950" onClick={restart}>
              Restart
            </button>
          </div>
        ) : null}
      </aside>
    </main>
  );
}
