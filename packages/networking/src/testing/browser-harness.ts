import { Effect, Stream } from 'effect';
import { createNetworkingClient, type NetworkingClient, type NetworkingClientOptions } from '../client';

type ConnectResult = { readonly ok: true } | { readonly ok: false; readonly tag: string };

type Harness = {
  readonly events: Array<unknown>;
  create: (options: NetworkingClientOptions) => void;
  connect: () => Promise<ConnectResult>;
  close: () => Promise<void>;
};

const events: Array<unknown> = [];
let client: NetworkingClient | undefined;

function requireClient(): NetworkingClient {
  if (client === undefined) {
    throw new Error('client has not been created');
  }
  return client;
}

const harness: Harness = {
  events,
  create(options) {
    events.length = 0;
    client = createNetworkingClient(options);
    Effect.runFork(Stream.runForEach(client.events, (event) => Effect.sync(() => events.push(event))));
  },
  async connect() {
    try {
      await Effect.runPromise(requireClient().connect());
      return { ok: true };
    } catch (error) {
      const tag =
        typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string'
          ? error._tag
          : 'unknown';
      return { ok: false, tag };
    }
  },
  async close() {
    await Effect.runPromise(requireClient().close());
  },
};

Object.assign(globalThis, { harness });
