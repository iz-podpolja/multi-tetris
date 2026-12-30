import { Effect, PubSub, Schema, Stream } from 'effect';
import { copyBytes, encodeControl, parseControl } from './shared/control';
import { normalizePath } from './shared/path';

export class ConnectError extends Schema.TaggedError<ConnectError>()('ConnectError', {
  reason: Schema.String,
}) {}

export class JoinRefusedError extends Schema.TaggedError<JoinRefusedError>()('JoinRefusedError', {
  roomId: Schema.String,
}) {}

export class NotConnectedError extends Schema.TaggedError<NotConnectedError>()('NotConnectedError', {}) {}

export type Connected = {
  readonly _tag: 'Connected';
  readonly connectionId: string;
};

export type Disconnected = {
  readonly _tag: 'Disconnected';
};

export type RosterChanged = {
  readonly _tag: 'RosterChanged';
  readonly roomId: string;
  readonly connectionIds: ReadonlyArray<string>;
};

export type MessageReceived = {
  readonly _tag: 'MessageReceived';
  readonly bytes: Uint8Array;
};

export type NetworkingClientEvent = Connected | Disconnected | RosterChanged | MessageReceived;

export type NetworkingClientOptions = {
  readonly url: string;
  readonly path?: string;
};

export type NetworkingClient = {
  readonly events: Stream.Stream<NetworkingClientEvent>;
  connect: () => Effect.Effect<void, ConnectError>;
  close: () => Effect.Effect<void>;
  join: (roomId: string) => Effect.Effect<void, JoinRefusedError | NotConnectedError>;
  leave: (roomId: string) => Effect.Effect<void, NotConnectedError>;
  send: (bytes: Uint8Array) => Effect.Effect<void, NotConnectedError>;
};

type PendingJoin = {
  readonly succeed: () => void;
  readonly fail: (error: JoinRefusedError | NotConnectedError) => void;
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

function rosterSet(ids: Iterable<string>): Array<string> {
  return [...new Set(ids)];
}

export function createNetworkingClient(options: NetworkingClientOptions): NetworkingClient {
  const path = normalizePath(options.path);
  const url = websocketUrl(options.url, path);
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingClientEvent>());

  let closed = false;
  let socket: WebSocket | undefined;
  let connectionId: string | undefined;
  const rooms = new Map<string, Set<string>>();
  const pendingJoins = new Map<string, Array<PendingJoin>>();

  const emitRoster = (roomId: string): void => {
    const connectionIds = rosterSet(rooms.get(roomId) ?? []);
    publish(pubsub, { _tag: 'RosterChanged', roomId, connectionIds });
  };

  const settleJoins = (roomId: string, result: 'ok' | JoinRefusedError | NotConnectedError): void => {
    const pending = pendingJoins.get(roomId) ?? [];
    pendingJoins.delete(roomId);
    for (const join of pending) {
      if (result === 'ok') {
        join.succeed();
      } else {
        join.fail(result);
      }
    }
  };

  const failPendingJoins = (error: NotConnectedError): void => {
    for (const roomId of [...pendingJoins.keys()]) {
      settleJoins(roomId, error);
    }
  };

  const closeSocket = (): void => {
    const current = socket;
    socket = undefined;
    connectionId = undefined;
    rooms.clear();
    failPendingJoins(new NotConnectedError());
    if (current !== undefined && current.readyState !== WebSocket.CLOSED && current.readyState !== WebSocket.CLOSING) {
      current.close();
    }
  };

  const requireSocket = (): WebSocket | undefined => {
    if (closed || socket === undefined || connectionId === undefined || socket.readyState !== WebSocket.OPEN) {
      return undefined;
    }
    return socket;
  };

  const handleControl = (text: string): string | undefined => {
    const message = parseControl(text);
    if (message === undefined) {
      return undefined;
    }
    switch (message.type) {
      case 'connected':
        return message.connectionId;
      case 'roster': {
        rooms.set(message.roomId, new Set(message.connectionIds));
        emitRoster(message.roomId);
        settleJoins(message.roomId, 'ok');
        return undefined;
      }
      case 'memberJoined': {
        const members = rooms.get(message.roomId) ?? new Set<string>();
        members.add(message.connectionId);
        rooms.set(message.roomId, members);
        emitRoster(message.roomId);
        return undefined;
      }
      case 'memberLeft': {
        const members = rooms.get(message.roomId);
        if (members !== undefined) {
          members.delete(message.connectionId);
          emitRoster(message.roomId);
        }
        return undefined;
      }
      case 'joinRefused':
        settleJoins(message.roomId, new JoinRefusedError({ roomId: message.roomId }));
        return undefined;
      default:
        return undefined;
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
        next.binaryType = 'arraybuffer';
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
            rooms.clear();
            failPendingJoins(new NotConnectedError());
            publish(pubsub, { _tag: 'Disconnected' });
          }
        });
        next.addEventListener('message', (event) => {
          if (typeof event.data === 'string') {
            const nextConnectionId = handleControl(event.data);
            if (nextConnectionId === undefined || settled) {
              return;
            }
            settled = true;
            connectionId = nextConnectionId;
            publish(pubsub, { _tag: 'Connected', connectionId: nextConnectionId });
            resume(Effect.void);
            return;
          }
          if (event.data instanceof ArrayBuffer) {
            publish(pubsub, { _tag: 'MessageReceived', bytes: copyBytes(new Uint8Array(event.data)) });
          }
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
    join: (roomId) =>
      Effect.callback<void, JoinRefusedError | NotConnectedError>((resume) => {
        const current = requireSocket();
        if (current === undefined) {
          resume(Effect.fail(new NotConnectedError()));
          return;
        }
        const pending = pendingJoins.get(roomId) ?? [];
        pending.push({
          succeed: () => {
            resume(Effect.void);
          },
          fail: (error) => {
            resume(Effect.fail(error));
          },
        });
        pendingJoins.set(roomId, pending);
        current.send(encodeControl({ type: 'join', roomId }));
      }),
    leave: (roomId) =>
      Effect.suspend(() => {
        const current = requireSocket();
        if (current === undefined) {
          return Effect.fail(new NotConnectedError());
        }
        current.send(encodeControl({ type: 'leave', roomId }));
        rooms.delete(roomId);
        return Effect.void;
      }),
    send: (bytes) =>
      Effect.suspend(() => {
        const current = requireSocket();
        if (current === undefined) {
          return Effect.fail(new NotConnectedError());
        }
        current.send(copyBytes(bytes));
        return Effect.void;
      }),
  };
}
