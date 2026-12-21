import { Effect } from 'effect';
import { ProtocolDecodeError, ProtocolEncodeError } from './errors';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export class ByteWriter {
  private readonly bytes: Array<number> = [];

  u8(value: number): void {
    this.bytes.push(value & 0xff);
  }

  u16(value: number): void {
    this.u8(value >>> 8);
    this.u8(value);
  }

  u32(value: number): void {
    this.u8(value >>> 24);
    this.u8(value >>> 16);
    this.u8(value >>> 8);
    this.u8(value);
  }

  u64(value: number): void {
    const big = BigInt(value);
    for (let shift = 56n; shift >= 0n; shift -= 8n) {
      this.u8(Number((big >> shift) & 0xffn));
    }
  }

  i16(value: number): void {
    this.u16(value & 0xffff);
  }

  raw(bytes: Uint8Array): void {
    for (const byte of bytes) {
      this.bytes.push(byte);
    }
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

export class ByteReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  remaining(): number {
    return this.bytes.length - this.offset;
  }

  u8(): Effect.Effect<number, ProtocolDecodeError> {
    return this.take(1).pipe(Effect.map((slice) => slice[0] ?? 0));
  }

  u16(): Effect.Effect<number, ProtocolDecodeError> {
    return this.take(2).pipe(Effect.map((slice) => ((slice[0] ?? 0) << 8) | (slice[1] ?? 0)));
  }

  u32(): Effect.Effect<number, ProtocolDecodeError> {
    return this.take(4).pipe(
      Effect.map(
        (slice) => (((slice[0] ?? 0) << 24) | ((slice[1] ?? 0) << 16) | ((slice[2] ?? 0) << 8) | (slice[3] ?? 0)) >>> 0,
      ),
    );
  }

  u64(): Effect.Effect<number, ProtocolDecodeError> {
    return this.take(8).pipe(
      Effect.flatMap((slice) => {
        let value = 0n;
        for (const byte of slice) {
          value = (value << 8n) | BigInt(byte);
        }
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
          return Effect.fail(new ProtocolDecodeError({ reason: 'invalidValue' }));
        }
        return Effect.succeed(Number(value));
      }),
    );
  }

  i16(): Effect.Effect<number, ProtocolDecodeError> {
    return this.u16().pipe(Effect.map((value) => (value & 0x8000 ? value - 0x10000 : value)));
  }

  utf8(maxBytes: number, allowEmpty: boolean): Effect.Effect<string, ProtocolDecodeError> {
    return this.u8().pipe(
      Effect.flatMap((length) => {
        if (length > maxBytes || (!allowEmpty && length === 0)) {
          return Effect.fail(new ProtocolDecodeError({ reason: 'invalidBounds' }));
        }
        return this.take(length).pipe(
          Effect.flatMap((slice) => {
            try {
              return Effect.succeed(utf8Decoder.decode(slice));
            } catch {
              return Effect.fail(new ProtocolDecodeError({ reason: 'invalidUtf8' }));
            }
          }),
        );
      }),
    );
  }

  finish(): Effect.Effect<void, ProtocolDecodeError> {
    if (this.remaining() !== 0) {
      return Effect.fail(new ProtocolDecodeError({ reason: 'trailingBytes' }));
    }
    return Effect.void;
  }

  private take(length: number): Effect.Effect<Uint8Array, ProtocolDecodeError> {
    if (this.offset + length > this.bytes.length) {
      return Effect.fail(new ProtocolDecodeError({ reason: 'truncated' }));
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return Effect.succeed(slice);
  }
}

export function encodeUtf8(
  value: string,
  maxBytes: number,
  allowEmpty: boolean,
): Effect.Effect<Uint8Array, ProtocolEncodeError> {
  const encoded = utf8Encoder.encode(value);
  if (encoded.length > maxBytes || (!allowEmpty && encoded.length === 0)) {
    return Effect.fail(new ProtocolEncodeError({ reason: 'invalidBounds' }));
  }
  return Effect.succeed(encoded);
}

export function writeUtf8(
  writer: ByteWriter,
  value: string,
  maxBytes: number,
  allowEmpty: boolean,
): Effect.Effect<void, ProtocolEncodeError> {
  return Effect.gen(function* () {
    const encoded = yield* encodeUtf8(value, maxBytes, allowEmpty);
    writer.u8(encoded.length);
    writer.raw(encoded);
  });
}
