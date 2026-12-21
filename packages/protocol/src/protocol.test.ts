import { Effect, Random } from 'effect';
import {
  addPlayer,
  createGame,
  type GameState,
  GameStates,
  PlayerId,
  serializePosition,
  startGame,
  Tetronimoes,
} from 'game-logic';
import { describe, expect, it } from 'vitest';
import { crc32OfPacket } from './crc32';
import {
  decodeGameStateDto,
  decodePlayerStateDto,
  encodeGameStateDto,
  encodePlayerStateDto,
  fromGameStateDto,
  fromPlayerStateDto,
  GAME_STATE_DTO_TYPE,
  HEADER_LENGTH,
  MAX_PLAYER_NAME_BYTES,
  PROTOCOL_VERSION,
  ProtocolDecodeError,
  toGameStateDto,
  toPlayerStateDto,
} from './index';

const seed = 'protocol';
const meta = { gameId: 'game-1', createdAt: 1_735_000_000_123 };

function run<A, E>(effect: Effect.Effect<A, E>): A {
  return Effect.runSync(effect);
}

function runGame<A, E>(effect: Effect.Effect<A, E>): A {
  return Effect.runSync(effect.pipe(Random.withSeed(seed)));
}

function startedGame(): GameState {
  const created = runGame(createGame(1));
  const joined = runGame(addPlayer(created, PlayerId('local'), false));
  return runGame(startGame(joined));
}

function roundTripGame(game: GameState): GameState {
  const dto = run(toGameStateDto(game, meta));
  const bytes = run(encodeGameStateDto(dto));
  return fromGameStateDto(run(decodeGameStateDto(bytes)));
}

describe('GameState DTO', () => {
  it('round-trips an empty created game', () => {
    const created = runGame(createGame(2));
    expect(roundTripGame(created)).toEqual(created);
  });

  it('round-trips a started game with pieces', () => {
    const started = startedGame();
    expect(started.state).toBe(GameStates.Started);
    expect(roundTripGame(started)).toEqual(started);
  });

  it('round-trips a completed game with overflow blocks at y < 0', () => {
    const started = startedGame();
    const owner = PlayerId('local');
    const overflow = { position: [0, -1] as [number, number], from: Tetronimoes.I, owner };
    const completed: GameState = {
      ...started,
      state: GameStates.Completed,
      board: {
        ...started.board,
        blocks: {
          ...started.board.blocks,
          [serializePosition(overflow.position)]: overflow,
        },
      },
    };
    const restored = roundTripGame(completed);
    expect(restored.state).toBe(GameStates.Completed);
    expect(restored.board.blocks[serializePosition([0, -1])]).toEqual(overflow);
    expect(restored).toEqual(completed);
  });

  it('restores engine state aside from the wire-only id and timestamp', () => {
    const started = startedGame();
    const dto = run(toGameStateDto(started, meta));
    expect(dto.gameId).toBe(meta.gameId);
    expect(dto.createdAt).toBe(meta.createdAt);
    expect(fromGameStateDto(dto)).toEqual(started);
  });

  it('rejects a CRC mismatch', () => {
    const dto = run(toGameStateDto(runGame(createGame(1)), meta));
    const bytes = run(encodeGameStateDto(dto));
    const corrupted = bytes.slice();
    corrupted[HEADER_LENGTH] = (corrupted[HEADER_LENGTH] ?? 0) ^ 0xff;
    const error = run(Effect.flip(decodeGameStateDto(corrupted)));
    expect(error).toBeInstanceOf(ProtocolDecodeError);
    expect(error.reason).toBe('crcMismatch');
  });

  it('rejects a truncated packet', () => {
    const dto = run(toGameStateDto(runGame(createGame(1)), meta));
    const bytes = run(encodeGameStateDto(dto));
    const headerError = run(Effect.flip(decodeGameStateDto(bytes.subarray(0, HEADER_LENGTH - 1))));
    expect(headerError.reason).toBe('truncated');
    const bodyError = run(Effect.flip(decodeGameStateDto(bytes.subarray(0, bytes.length - 1))));
    expect(bodyError.reason).toBe('crcMismatch');
  });

  it('rejects the wrong type tag', () => {
    const dto = run(toGameStateDto(runGame(createGame(1)), meta));
    const bytes = run(encodeGameStateDto(dto));
    const error = run(Effect.flip(decodePlayerStateDto(bytes)));
    expect(error.reason).toBe('unexpectedType');
  });

  it('rejects nine players', () => {
    const dto = run(toGameStateDto(runGame(createGame(1)), meta));
    const bytes = run(encodeGameStateDto(dto));
    const tampered = bytes.slice();
    const playerCountOffset = HEADER_LENGTH + 8 + 1 + meta.gameId.length + 1;
    tampered[playerCountOffset] = 9;
    const body = tampered.subarray(HEADER_LENGTH);
    const crc = crc32OfPacket(PROTOCOL_VERSION, GAME_STATE_DTO_TYPE, body);
    tampered[2] = (crc >>> 24) & 0xff;
    tampered[3] = (crc >>> 16) & 0xff;
    tampered[4] = (crc >>> 8) & 0xff;
    tampered[5] = crc & 0xff;
    const error = run(Effect.flip(decodeGameStateDto(tampered)));
    expect(error.reason).toBe('invalidBounds');
  });

  it('rejects an oversize game id', () => {
    const dto = {
      ...run(toGameStateDto(runGame(createGame(1)), meta)),
      gameId: 'g'.repeat(65),
    };
    const error = run(Effect.flip(encodeGameStateDto(dto)));
    expect(error.reason).toBe('invalidBounds');
  });
});

describe('PlayerState DTO', () => {
  it('round-trips a player with an active piece', () => {
    const started = startedGame();
    const player = started.players[0];
    const piece = started.board.pieces[PlayerId('local')];
    expect(player).toBeDefined();
    expect(piece).toBeDefined();
    if (!player || !piece) {
      throw new Error('expected player and piece');
    }
    const dto = toPlayerStateDto(player, piece, meta);
    const restored = fromPlayerStateDto(run(decodePlayerStateDto(run(encodePlayerStateDto(dto)))));
    expect(restored).toEqual({ ...meta, player, piece });
  });

  it('round-trips a player without a piece', () => {
    const created = runGame(createGame(1));
    const joined = runGame(addPlayer(created, PlayerId('local'), false));
    const player = joined.players[0];
    expect(player).toBeDefined();
    if (!player) {
      throw new Error('expected player');
    }
    const dto = toPlayerStateDto(player, undefined, meta);
    const restored = fromPlayerStateDto(run(decodePlayerStateDto(run(encodePlayerStateDto(dto)))));
    expect(restored.piece).toBeUndefined();
    expect(restored.player).toEqual(player);
  });

  it('rejects an oversize player name', () => {
    const created = runGame(createGame(1));
    const joined = runGame(addPlayer(created, PlayerId('local'), false));
    const player = joined.players[0];
    expect(player).toBeDefined();
    if (!player) {
      throw new Error('expected player');
    }
    const dto = toPlayerStateDto({ ...player, name: 'n'.repeat(MAX_PLAYER_NAME_BYTES + 1) }, undefined, meta);
    const error = run(Effect.flip(encodePlayerStateDto(dto)));
    expect(error.reason).toBe('invalidBounds');
  });
});

describe('packet header', () => {
  it('writes version and game-state type tag', () => {
    const dto = run(toGameStateDto(runGame(createGame(1)), meta));
    const bytes = run(encodeGameStateDto(dto));
    expect(bytes[0]).toBe(PROTOCOL_VERSION);
    expect(bytes[1]).toBe(GAME_STATE_DTO_TYPE);
  });
});
