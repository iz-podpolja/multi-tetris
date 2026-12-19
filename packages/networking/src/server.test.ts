import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { createNetworkingServer } from './server';

describe('createNetworkingServer', () => {
  it('constructs a server whose start and stop succeed', () => {
    const server = createNetworkingServer();

    expect(server.start).toBeTypeOf('function');
    expect(server.stop).toBeTypeOf('function');
    expect(Effect.runSync(server.start())).toBeUndefined();
    expect(Effect.runSync(server.stop())).toBeUndefined();
  });
});
