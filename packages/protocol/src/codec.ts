import { Effect } from 'effect';
import {
  BOARD_HEIGHT,
  CELLS_PER_PLAYER,
  type GameStates,
  GameStates as GameStateValues,
  MAX_LEVEL,
  MAX_PLAYERS,
  MIN_PLAYERS,
  type PieceState,
  PlayerId,
  type PlayerState,
  type Rotation,
  Tetronimoes,
} from 'game-logic';
import { ByteReader, ByteWriter, writeUtf8 } from './bytes';
import { crc32OfPacket } from './crc32';
import { ProtocolDecodeError, ProtocolEncodeError } from './errors';
import type { GameStateDto, PlayerStateDto, VisibleCell } from './types';

export const PROTOCOL_VERSION = 1;
export const GAME_STATE_DTO_TYPE = 1;
export const PLAYER_STATE_DTO_TYPE = 2;
export const MAX_GAME_ID_BYTES = 64;
export const MAX_PLAYER_ID_BYTES = 64;
export const MAX_PLAYER_NAME_BYTES = 32;
export const HEADER_LENGTH = 6;

const tetrominoList = [
  Tetronimoes.I,
  Tetronimoes.J,
  Tetronimoes.L,
  Tetronimoes.O,
  Tetronimoes.S,
  Tetronimoes.T,
  Tetronimoes.Z,
] as const;

const phaseList = [GameStateValues.Created, GameStateValues.Started, GameStateValues.Completed] as const;

function isUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isSafeTimestamp(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function isInt16(value: number): boolean {
  return Number.isInteger(value) && value >= -0x8000 && value <= 0x7fff;
}

function tetrominoIndex(type: Tetronimoes): number {
  return tetrominoList.indexOf(type);
}

function phaseIndex(state: GameStates): number {
  return phaseList.indexOf(state);
}

function packCell(type: Tetronimoes, ownerIndex: number): number {
  return 1 + tetrominoIndex(type) + (ownerIndex << 3);
}

function unpackCell(cell: number): { type: Tetronimoes; ownerIndex: number } | undefined {
  if (cell === 0) {
    return undefined;
  }
  const packed = cell - 1;
  const type = tetrominoList[packed & 0b111];
  const ownerIndex = packed >> 3;
  if (type === undefined || ownerIndex > 7) {
    return undefined;
  }
  return { type, ownerIndex };
}

function playerIndexOf(players: Array<PlayerState>, playerId: PlayerId): number {
  return players.findIndex((player) => player.id === playerId);
}

function writeHeader(writer: ByteWriter, type: number, body: Uint8Array): Uint8Array {
  writer.u8(PROTOCOL_VERSION);
  writer.u8(type);
  writer.u32(crc32OfPacket(PROTOCOL_VERSION, type, body));
  writer.raw(body);
  return writer.toUint8Array();
}

function readHeader(bytes: Uint8Array, expectedType: number): Effect.Effect<{ body: Uint8Array }, ProtocolDecodeError> {
  if (bytes.length < HEADER_LENGTH) {
    return Effect.fail(new ProtocolDecodeError({ reason: 'truncated' }));
  }
  const version = bytes[0] ?? 0;
  const type = bytes[1] ?? 0;
  const crc = (((bytes[2] ?? 0) << 24) | ((bytes[3] ?? 0) << 16) | ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0)) >>> 0;
  if (version !== PROTOCOL_VERSION) {
    return Effect.fail(new ProtocolDecodeError({ reason: 'unsupportedVersion' }));
  }
  if (type !== expectedType) {
    return Effect.fail(new ProtocolDecodeError({ reason: 'unexpectedType' }));
  }
  const body = bytes.subarray(HEADER_LENGTH);
  if (crc32OfPacket(version, type, body) !== crc) {
    return Effect.fail(new ProtocolDecodeError({ reason: 'crcMismatch' }));
  }
  return Effect.succeed({ body });
}

function writePlayer(writer: ByteWriter, player: PlayerState): Effect.Effect<void, ProtocolEncodeError> {
  return Effect.gen(function* () {
    if (tetrominoIndex(player.nextPiece) < 0 || !isUint32(player.score)) {
      return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
    }
    yield* writeUtf8(writer, player.id, MAX_PLAYER_ID_BYTES, false);
    yield* writeUtf8(writer, player.name, MAX_PLAYER_NAME_BYTES, true);
    writer.u8(tetrominoIndex(player.nextPiece));
    writer.u32(player.score);
    writer.u8(player.ai ? 1 : 0);
  });
}

function readPlayer(reader: ByteReader): Effect.Effect<PlayerState, ProtocolDecodeError> {
  return Effect.gen(function* () {
    const id = yield* reader.utf8(MAX_PLAYER_ID_BYTES, false);
    const name = yield* reader.utf8(MAX_PLAYER_NAME_BYTES, true);
    const nextPiece = tetrominoList[yield* reader.u8()];
    const score = yield* reader.u32();
    const ai = yield* reader.u8();
    if (nextPiece === undefined || (ai !== 0 && ai !== 1)) {
      return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
    }
    return { id: PlayerId(id), name, nextPiece, score, ai: ai === 1 };
  });
}

function writePiece(writer: ByteWriter, piece: PieceState): Effect.Effect<void, ProtocolEncodeError> {
  if (
    tetrominoIndex(piece.type) < 0 ||
    piece.rotation < 0 ||
    piece.rotation > 3 ||
    !isInt16(piece.translation[0]) ||
    !isInt16(piece.translation[1])
  ) {
    return Effect.fail(new ProtocolEncodeError({ reason: 'invalidValue' }));
  }
  writer.u8(tetrominoIndex(piece.type));
  writer.u8(piece.rotation);
  writer.i16(piece.translation[0]);
  writer.i16(piece.translation[1]);
  return Effect.void;
}

function readPiece(reader: ByteReader): Effect.Effect<PieceState, ProtocolDecodeError> {
  return Effect.gen(function* () {
    const type = tetrominoList[yield* reader.u8()];
    const rotation = yield* reader.u8();
    const x = yield* reader.i16();
    const y = yield* reader.i16();
    if (type === undefined || rotation > 3) {
      return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
    }
    return { type, rotation: rotation as Rotation, translation: [x, y] };
  });
}

function encodeGameStateBody(dto: GameStateDto): Effect.Effect<Uint8Array, ProtocolEncodeError> {
  return Effect.gen(function* () {
    if (
      !isSafeTimestamp(dto.createdAt) ||
      !Number.isInteger(dto.playerCount) ||
      dto.playerCount < MIN_PLAYERS ||
      dto.playerCount > MAX_PLAYERS ||
      dto.players.length > dto.playerCount ||
      phaseIndex(dto.state) < 0 ||
      !isUint32(dto.score) ||
      !Number.isInteger(dto.level) ||
      dto.level < 1 ||
      dto.level > MAX_LEVEL ||
      !isUint32(dto.linesCleared)
    ) {
      return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
    }
    const width = CELLS_PER_PLAYER * dto.playerCount;
    if (dto.visibleCells.length !== width * BOARD_HEIGHT) {
      return yield* new ProtocolEncodeError({ reason: 'invalidBounds' });
    }

    const writer = new ByteWriter();
    writer.u64(dto.createdAt);
    yield* writeUtf8(writer, dto.gameId, MAX_GAME_ID_BYTES, false);
    writer.u8(phaseIndex(dto.state));
    writer.u8(dto.playerCount);
    writer.u32(dto.score);
    writer.u8(dto.level);
    writer.u32(dto.linesCleared);
    writer.u8(dto.players.length);
    for (const player of dto.players) {
      yield* writePlayer(writer, player);
    }

    for (let index = 0; index < dto.visibleCells.length; index++) {
      const cell = dto.visibleCells[index];
      if (cell === null || cell === undefined) {
        writer.u8(0);
        continue;
      }
      const ownerIndex = playerIndexOf(dto.players, cell.owner);
      const x = index % width;
      const y = Math.floor(index / width);
      if (ownerIndex < 0 || tetrominoIndex(cell.from) < 0 || cell.position[0] !== x || cell.position[1] !== y) {
        return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
      }
      writer.u8(packCell(cell.from, ownerIndex));
    }

    if (dto.overflowBlocks.length > 0xffff) {
      return yield* new ProtocolEncodeError({ reason: 'invalidBounds' });
    }
    writer.u16(dto.overflowBlocks.length);
    for (const block of dto.overflowBlocks) {
      const ownerIndex = playerIndexOf(dto.players, block.owner);
      if (
        ownerIndex < 0 ||
        tetrominoIndex(block.from) < 0 ||
        !Number.isInteger(block.position[0]) ||
        block.position[0] < 0 ||
        block.position[0] >= width ||
        !isInt16(block.position[1]) ||
        block.position[1] >= 0
      ) {
        return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
      }
      writer.u8(block.position[0]);
      writer.i16(block.position[1]);
      writer.u8(packCell(block.from, ownerIndex));
    }

    if (dto.pieces.length > dto.players.length) {
      return yield* new ProtocolEncodeError({ reason: 'invalidBounds' });
    }
    writer.u8(dto.pieces.length);
    const seen = new Set<PlayerId>();
    for (const entry of dto.pieces) {
      const ownerIndex = playerIndexOf(dto.players, entry.playerId);
      if (ownerIndex < 0 || seen.has(entry.playerId)) {
        return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
      }
      seen.add(entry.playerId);
      writer.u8(ownerIndex);
      yield* writePiece(writer, entry.piece);
    }
    return writer.toUint8Array();
  });
}

function decodeGameStateBody(body: Uint8Array): Effect.Effect<GameStateDto, ProtocolDecodeError> {
  return Effect.gen(function* () {
    const reader = new ByteReader(body);
    const createdAt = yield* reader.u64();
    const gameId = yield* reader.utf8(MAX_GAME_ID_BYTES, false);
    const state = phaseList[yield* reader.u8()];
    const playerCount = yield* reader.u8();
    const score = yield* reader.u32();
    const level = yield* reader.u8();
    const linesCleared = yield* reader.u32();
    const playerLength = yield* reader.u8();
    if (
      state === undefined ||
      playerCount < MIN_PLAYERS ||
      playerCount > MAX_PLAYERS ||
      playerLength > playerCount ||
      level < 1 ||
      level > MAX_LEVEL
    ) {
      return yield* new ProtocolDecodeError({ reason: 'invalidBounds' });
    }

    const players: Array<PlayerState> = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < playerLength; i++) {
      const player = yield* readPlayer(reader);
      if (seenIds.has(player.id)) {
        return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
      }
      seenIds.add(player.id);
      players.push(player);
    }

    const width = CELLS_PER_PLAYER * playerCount;
    const visibleCells: Array<VisibleCell> = [];
    for (let index = 0; index < width * BOARD_HEIGHT; index++) {
      const packed = yield* reader.u8();
      if (packed === 0) {
        visibleCells.push(null);
        continue;
      }
      const unpacked = unpackCell(packed);
      const owner = unpacked === undefined ? undefined : players[unpacked.ownerIndex];
      if (unpacked === undefined || owner === undefined) {
        return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
      }
      visibleCells.push({
        position: [index % width, Math.floor(index / width)],
        from: unpacked.type,
        owner: owner.id,
      });
    }

    const overflowCount = yield* reader.u16();
    const overflowBlocks: GameStateDto['overflowBlocks'] = [];
    for (let i = 0; i < overflowCount; i++) {
      const x = yield* reader.u8();
      const y = yield* reader.i16();
      const packed = yield* reader.u8();
      const unpacked = unpackCell(packed);
      const owner = unpacked === undefined ? undefined : players[unpacked.ownerIndex];
      if (x >= width || y >= 0 || unpacked === undefined || owner === undefined) {
        return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
      }
      overflowBlocks.push({ position: [x, y], from: unpacked.type, owner: owner.id });
    }

    const pieceCount = yield* reader.u8();
    if (pieceCount > players.length) {
      return yield* new ProtocolDecodeError({ reason: 'invalidBounds' });
    }
    const pieces: GameStateDto['pieces'] = [];
    const seenPieces = new Set<number>();
    for (let i = 0; i < pieceCount; i++) {
      const ownerIndex = yield* reader.u8();
      const piece = yield* readPiece(reader);
      const owner = players[ownerIndex];
      if (owner === undefined || seenPieces.has(ownerIndex)) {
        return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
      }
      seenPieces.add(ownerIndex);
      pieces.push({ playerId: owner.id, piece });
    }
    yield* reader.finish();
    return {
      gameId,
      createdAt,
      state,
      playerCount,
      score,
      level,
      linesCleared,
      players,
      visibleCells,
      overflowBlocks,
      pieces,
    };
  });
}

function encodePlayerStateBody(dto: PlayerStateDto): Effect.Effect<Uint8Array, ProtocolEncodeError> {
  return Effect.gen(function* () {
    if (!isSafeTimestamp(dto.createdAt)) {
      return yield* new ProtocolEncodeError({ reason: 'invalidValue' });
    }
    const writer = new ByteWriter();
    writer.u64(dto.createdAt);
    yield* writeUtf8(writer, dto.gameId, MAX_GAME_ID_BYTES, false);
    yield* writePlayer(writer, dto.player);
    if (dto.piece === undefined) {
      writer.u8(0);
    } else {
      writer.u8(1);
      yield* writePiece(writer, dto.piece);
    }
    return writer.toUint8Array();
  });
}

function decodePlayerStateBody(body: Uint8Array): Effect.Effect<PlayerStateDto, ProtocolDecodeError> {
  return Effect.gen(function* () {
    const reader = new ByteReader(body);
    const createdAt = yield* reader.u64();
    const gameId = yield* reader.utf8(MAX_GAME_ID_BYTES, false);
    const player = yield* readPlayer(reader);
    const hasPiece = yield* reader.u8();
    if (hasPiece !== 0 && hasPiece !== 1) {
      return yield* new ProtocolDecodeError({ reason: 'invalidValue' });
    }
    const piece = hasPiece === 1 ? yield* readPiece(reader) : undefined;
    yield* reader.finish();
    return { gameId, createdAt, player, piece };
  });
}

export function encodeGameStateDto(dto: GameStateDto): Effect.Effect<Uint8Array, ProtocolEncodeError> {
  return encodeGameStateBody(dto).pipe(Effect.map((body) => writeHeader(new ByteWriter(), GAME_STATE_DTO_TYPE, body)));
}

export function decodeGameStateDto(bytes: Uint8Array): Effect.Effect<GameStateDto, ProtocolDecodeError> {
  return readHeader(bytes, GAME_STATE_DTO_TYPE).pipe(Effect.flatMap(({ body }) => decodeGameStateBody(body)));
}

export function encodePlayerStateDto(dto: PlayerStateDto): Effect.Effect<Uint8Array, ProtocolEncodeError> {
  return encodePlayerStateBody(dto).pipe(
    Effect.map((body) => writeHeader(new ByteWriter(), PLAYER_STATE_DTO_TYPE, body)),
  );
}

export function decodePlayerStateDto(bytes: Uint8Array): Effect.Effect<PlayerStateDto, ProtocolDecodeError> {
  return readHeader(bytes, PLAYER_STATE_DTO_TYPE).pipe(Effect.flatMap(({ body }) => decodePlayerStateBody(body)));
}
