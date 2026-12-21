import { Cause, Effect, Exit, Option } from 'effect';
import {
  addPlayer,
  applyMove,
  createGame,
  type GameState,
  GameStates,
  type Move,
  PlayerId,
  type Rotation,
  startGame,
  tick,
} from 'game-logic';

export const LOCAL_PLAYER_ID = PlayerId('local');

function run<A, E>(effect: Effect.Effect<A, E>): A {
  return Effect.runSync(effect);
}

export function createLocalGame(): GameState {
  const created = run(createGame(1));
  const joined = run(addPlayer(created, LOCAL_PLAYER_ID, false));
  return run(startGame(joined));
}

export function tryApplyMove(gameState: GameState, move: Move): GameState {
  if (gameState.state !== GameStates.Started) {
    return gameState;
  }
  const exit = Effect.runSync(Effect.exit(applyMove(gameState, LOCAL_PLAYER_ID, move)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (error !== undefined) {
    return gameState;
  }
  throw Cause.squash(exit.cause);
}

export function tryTick(gameState: GameState): GameState {
  if (gameState.state !== GameStates.Started) {
    return gameState;
  }
  return run(tick(gameState));
}

export function currentRotation(gameState: GameState): Rotation {
  return gameState.board.pieces[LOCAL_PLAYER_ID]?.rotation ?? 0;
}

export function rotateClockwise(rotation: Rotation): Rotation {
  return ((rotation + 1) % 4) as Rotation;
}

export function rotateCounterclockwise(rotation: Rotation): Rotation {
  return ((rotation + 3) % 4) as Rotation;
}
