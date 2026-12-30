import { Schema } from 'effect';

export class MessageTooLargeError extends Schema.TaggedError<MessageTooLargeError>()('MessageTooLargeError', {
  byteLength: Schema.Number,
  limit: Schema.Number,
}) {}
