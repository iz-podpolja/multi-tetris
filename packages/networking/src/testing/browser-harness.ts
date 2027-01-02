import { Effect, Stream } from 'effect';
import { createNetworkingClient, type NetworkingClient, type NetworkingClientOptions } from '../client';

type ConnectResult = { readonly ok: true } | { readonly ok: false; readonly tag: string; readonly reason?: string };
type JoinResult = { readonly ok: true } | { readonly ok: false; readonly tag: string };
type SendResult = { readonly ok: true } | { readonly ok: false; readonly tag: string };

type HarnessEvent = {
  readonly _tag: string;
  readonly connectionId?: string;
  readonly roomId?: string;
  readonly connectionIds?: ReadonlyArray<string>;
  readonly bytes?: ReadonlyArray<number>;
};

type Harness = {
  readonly events: Array<HarnessEvent>;
  create: (options: NetworkingClientOptions) => void;
  connect: () => Promise<ConnectResult>;
  close: () => Promise<void>;
  join: (roomId: string) => Promise<JoinResult>;
  leave: (roomId: string) => Promise<SendResult>;
  send: (bytes: ReadonlyArray<number>) => Promise<SendResult>;
  sendFilled: (length: number) => Promise<SendResult>;
  sendToPeer: (connectionId: string, bytes: ReadonlyArray<number>) => Promise<SendResult>;
};

const events: Array<HarnessEvent> = [];
let client: NetworkingClient | undefined;

function requireClient(): NetworkingClient {
  if (client === undefined) {
    throw new Error('client has not been created');
  }
  return client;
}

function errorTag(error: unknown): string {
  return typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string'
    ? error._tag
    : 'unknown';
}

function errorReason(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'reason' in error && typeof error.reason === 'string'
    ? error.reason
    : undefined;
}

function recordEvent(event: unknown): void {
  if (typeof event !== 'object' || event === null || !('_tag' in event) || typeof event._tag !== 'string') {
    return;
  }
  const recorded: {
    _tag: string;
    connectionId?: string;
    roomId?: string;
    connectionIds?: ReadonlyArray<string>;
    bytes?: ReadonlyArray<number>;
  } = { _tag: event._tag };
  if ('connectionId' in event && typeof event.connectionId === 'string') {
    recorded.connectionId = event.connectionId;
  }
  if ('roomId' in event && typeof event.roomId === 'string') {
    recorded.roomId = event.roomId;
  }
  if ('connectionIds' in event && Array.isArray(event.connectionIds)) {
    recorded.connectionIds = event.connectionIds.filter((id): id is string => typeof id === 'string');
  }
  if ('bytes' in event && event.bytes instanceof Uint8Array) {
    recorded.bytes = Array.from(event.bytes);
  }
  events.push(recorded);
}

function withTestIceServers(options: NetworkingClientOptions): NetworkingClientOptions {
  return { ...options, iceServers: options.iceServers ?? [] };
}

const harness: Harness = {
  events,
  create(options) {
    events.length = 0;
    client = createNetworkingClient(withTestIceServers(options));
    Effect.runFork(Stream.runForEach(client.events, (event) => Effect.sync(() => recordEvent(event))));
  },
  async connect() {
    try {
      await Effect.runPromise(requireClient().connect());
      return { ok: true };
    } catch (error) {
      const reason = errorReason(error);
      return reason === undefined ? { ok: false, tag: errorTag(error) } : { ok: false, tag: errorTag(error), reason };
    }
  },
  async close() {
    await Effect.runPromise(requireClient().close());
  },
  async join(roomId) {
    try {
      await Effect.runPromise(requireClient().join(roomId));
      return { ok: true };
    } catch (error) {
      return { ok: false, tag: errorTag(error) };
    }
  },
  async leave(roomId) {
    try {
      await Effect.runPromise(requireClient().leave(roomId));
      return { ok: true };
    } catch (error) {
      return { ok: false, tag: errorTag(error) };
    }
  },
  async send(bytes) {
    try {
      await Effect.runPromise(requireClient().send(new Uint8Array(bytes)));
      return { ok: true };
    } catch (error) {
      return { ok: false, tag: errorTag(error) };
    }
  },
  async sendFilled(length) {
    try {
      await Effect.runPromise(requireClient().send(new Uint8Array(length)));
      return { ok: true };
    } catch (error) {
      return { ok: false, tag: errorTag(error) };
    }
  },
  async sendToPeer(connectionId, bytes) {
    try {
      await Effect.runPromise(requireClient().sendToPeer(connectionId, new Uint8Array(bytes)));
      return { ok: true };
    } catch (error) {
      return { ok: false, tag: errorTag(error) };
    }
  },
};

Object.assign(globalThis, { harness });
