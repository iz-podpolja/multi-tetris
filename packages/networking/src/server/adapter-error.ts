import { Schema } from 'effect';

export class AdapterError extends Schema.TaggedError<AdapterError>()('AdapterError', {
  adapter: Schema.Literals(['store', 'bus']),
  reason: Schema.String,
}) {}
