import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { createNetworkingClient } from './client';

describe('createNetworkingClient', () => {
  it('constructs a client whose connect and close succeed', () => {
    const client = createNetworkingClient();

    expect(client.connect).toBeTypeOf('function');
    expect(client.close).toBeTypeOf('function');
    expect(Effect.runSync(client.connect())).toBeUndefined();
    expect(Effect.runSync(client.close())).toBeUndefined();
  });
});
