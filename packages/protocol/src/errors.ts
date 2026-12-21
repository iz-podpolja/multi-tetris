import { Schema } from 'effect';

const decodeReasons = [
  'truncated',
  'trailingBytes',
  'unsupportedVersion',
  'unexpectedType',
  'crcMismatch',
  'invalidUtf8',
  'invalidBounds',
  'invalidValue',
] as const;

export class ProtocolEncodeError extends Schema.TaggedError<ProtocolEncodeError>()('ProtocolEncodeError', {
  reason: Schema.String,
}) {}

export class ProtocolDecodeError extends Schema.TaggedError<ProtocolDecodeError>()('ProtocolDecodeError', {
  reason: Schema.Literals(decodeReasons),
}) {}
