import { Effect, PubSub, Schema, Stream } from 'effect';
import { normalizePath } from './shared/path';

export class ConnectError extends Schema.TaggedError<ConnectError>()('ConnectError', {
  reason: Schema.String,
}) {}

export type Connected = {
  readonly _tag: 'Connected';
  readonly connectionId: string;
};

export type Disconnected = {
  readonly _tag: 'Disconnected';
};

export type NetworkingClientEvent = Connected | Disconnected;

export type NetworkingClientOptions = {
  readonly url: string;
  readonly path?: string;
};

export type NetworkingClient = {
  readonly events: Stream.Stream<NetworkingClientEvent>;
  connect: () => Effect.Effect<void, ConnectError>;
  close: () => Effect.Effect<void>;
};

function websocketUrl(url: string, path: string): string {
  const parsed = new URL(url);
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  }
  parsed.pathname = path;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function publish(pubsub: PubSub.PubSub<NetworkingClientEvent>, event: NetworkingClientEvent): void {
  Effect.runSync(PubSub.publish(pubsub, event));
}

type ConnectedControl = {
  readonly type: unknown;
  readonly connectionId: unknown;
};

function hasConnectedFields(value: object): value is ConnectedControl {
  return 'type' in value && 'connectionId' in value;
}

function connectedControl(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !hasConnectedFields(value)) {
    return undefined;
  }
  if (value.type !== 'connected' || typeof value.connectionId !== 'string' || value.connectionId === '') {
    return undefined;
  }
  return value.connectionId;
}

export function createNetworkingClient(options: NetworkingClientOptions): NetworkingClient {
  const path = normalizePath(options.path);
  const url = websocketUrl(options.url, path);
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingClientEvent>());

  let closed = false;
  let socket: WebSocket | undefined;
  let connectionId: string | undefined;

  const closeSocket = (): void => {
    const current = socket;
    socket = undefined;
    connectionId = undefined;
    if (current !== undefined && current.readyState !== WebSocket.CLOSED && current.readyState !== WebSocket.CLOSING) {
      current.close();
    }
  };

  return {
    events: Stream.fromPubSub(pubsub),
    connect: () =>
      Effect.callback<void, ConnectError>((resume) => {
        if (closed) {
          resume(Effect.fail(new ConnectError({ reason: 'closed' })));
          return;
        }
        if (socket !== undefined && connectionId !== undefined) {
          resume(Effect.void);
          return;
        }

        let settled = false;
        const fail = (reason: string): void => {
          if (settled) {
            return;
          }
          settled = true;
          closeSocket();
          resume(Effect.fail(new ConnectError({ reason })));
        };

        let next: WebSocket;
        try {
          next = new WebSocket(url);
        } catch {
          fail('failed');
          return;
        }
        socket = next;

        next.addEventListener('error', () => {
          fail('failed');
        });
        next.addEventListener('close', () => {
          if (!settled) {
            fail('failed');
            return;
          }
          if (connectionId !== undefined) {
            connectionId = undefined;
            socket = undefined;
            publish(pubsub, { _tag: 'Disconnected' });
          }
        });
        next.addEventListener('message', (event) => {
          if (typeof event.data !== 'string') {
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(event.data) as unknown;
          } catch {
            return;
          }
          const nextConnectionId = connectedControl(parsed);
          if (nextConnectionId === undefined || settled) {
            return;
          }
          settled = true;
          connectionId = nextConnectionId;
          publish(pubsub, { _tag: 'Connected', connectionId: nextConnectionId });
          resume(Effect.void);
        });
      }),
    close: () =>
      Effect.sync(() => {
        closed = true;
        const hadConnection = connectionId !== undefined;
        closeSocket();
        if (hadConnection) {
          publish(pubsub, { _tag: 'Disconnected' });
        }
      }),
  };
}
