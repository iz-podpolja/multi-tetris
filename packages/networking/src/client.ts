import { Effect, PubSub, Schema, Stream } from 'effect';
import {
  appKind,
  type BatchMessage,
  controlKind,
  decodeBatch,
  encodeAppMessage,
  encodeBatch,
  encodeControlMessage,
} from './shared/batch';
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
  readonly sendCookies?: boolean;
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

type Transport = {
  sendControl: (text: string) => void;
  sendApp: (bytes: Uint8Array) => void;
  close: () => void;
};

const websocketWaitMs = 5_000;
const connectionIdHeader = 'x-networking-connection-id';
const connectionSecretHeader = 'x-networking-connection-secret';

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

function httpUrl(url: string, path: string, suffix = ''): string {
  const parsed = new URL(url);
  if (parsed.protocol === 'ws:') {
    parsed.protocol = 'http:';
  } else if (parsed.protocol === 'wss:') {
    parsed.protocol = 'https:';
  }
  parsed.pathname = `${path}${suffix}`;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createNetworkingClient(options: NetworkingClientOptions): NetworkingClient {
  const path = normalizePath(options.path);
  const wsUrl = websocketUrl(options.url, path);
  const credentials: RequestCredentials = options.sendCookies === true ? 'include' : 'omit';
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingClientEvent>());

  let closed = false;
  let connectionId: string | undefined;
  let secret: string | undefined;
  let transport: Transport | undefined;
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

  const dropLocal = (): void => {
    connectionId = undefined;
    secret = undefined;
    transport = undefined;
    rooms.clear();
    failPendingJoins(new NotConnectedError());
  };

  const handleControl = (text: string): { readonly connectionId: string; readonly secret: string } | undefined => {
    const message = parseControl(text);
    if (message === undefined) {
      return undefined;
    }
    switch (message.type) {
      case 'connected':
        return { connectionId: message.connectionId, secret: message.secret };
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

  const handleApp = (bytes: Uint8Array): void => {
    publish(pubsub, { _tag: 'MessageReceived', bytes: copyBytes(bytes) });
  };

  const requireTransport = (): Transport | undefined => {
    if (closed || transport === undefined || connectionId === undefined) {
      return undefined;
    }
    return transport;
  };

  const connectWebSocket = (): Promise<Transport> =>
    new Promise((resolve, reject) => {
      let settled = false;
      let socket: WebSocket;
      try {
        socket = new WebSocket(wsUrl);
      } catch {
        reject(new Error('failed'));
        return;
      }
      socket.binaryType = 'arraybuffer';

      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (error !== undefined) {
          socket.close();
          reject(error);
        }
      };

      const timer = setTimeout(() => {
        finish(new Error('timeout'));
      }, websocketWaitMs);

      socket.addEventListener('error', () => {
        finish(new Error('failed'));
      });
      socket.addEventListener('close', () => {
        if (!settled) {
          finish(new Error('failed'));
          return;
        }
        if (connectionId !== undefined && transport !== undefined) {
          dropLocal();
          publish(pubsub, { _tag: 'Disconnected' });
        }
      });
      socket.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          const opened = handleControl(event.data);
          if (opened !== undefined && !settled) {
            settled = true;
            clearTimeout(timer);
            connectionId = opened.connectionId;
            secret = opened.secret;
            const nextTransport: Transport = {
              sendControl: (text) => {
                socket.send(text);
              },
              sendApp: (bytes) => {
                socket.send(copyBytes(bytes));
              },
              close: () => {
                socket.close();
              },
            };
            transport = nextTransport;
            resolve(nextTransport);
          }
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          handleApp(new Uint8Array(event.data));
        }
      });
    });

  const pollingHeaders = (): HeadersInit => ({
    'content-type': 'application/octet-stream',
    [connectionIdHeader]: connectionId ?? '',
    [connectionSecretHeader]: secret ?? '',
  });

  const connectPolling = async (): Promise<Transport> => {
    const opened = await fetch(httpUrl(options.url, path), {
      method: 'POST',
      credentials,
    });
    if (!opened.ok) {
      throw new Error('failed');
    }
    const body = (await opened.json()) as { connectionId?: unknown; secret?: unknown };
    if (typeof body.connectionId !== 'string' || body.connectionId === '' || typeof body.secret !== 'string') {
      throw new Error('failed');
    }
    connectionId = body.connectionId;
    secret = body.secret;

    let stopped = false;
    let nextSeq = 1;
    let lastServerSeq = 0;
    let sending = Promise.resolve();
    const pending: Array<BatchMessage> = [];
    let unacked: { seq: number; messages: Array<BatchMessage> } | undefined;

    const post = async (suffix: string, payload: Uint8Array): Promise<Response> => {
      return fetch(httpUrl(options.url, path, suffix), {
        method: 'POST',
        credentials,
        headers: pollingHeaders(),
        body: copyBytes(payload),
      });
    };

    const deliver = (messages: ReadonlyArray<BatchMessage>): void => {
      for (const message of messages) {
        if (message.kind === controlKind) {
          handleControl(new TextDecoder().decode(message.bytes));
        } else if (message.kind === appKind) {
          handleApp(message.bytes);
        }
      }
    };

    const pollLoop = async (): Promise<void> => {
      while (!stopped && !closed) {
        try {
          const response = await post('/poll', encodeBatch({ seq: 0, ack: lastServerSeq, messages: [] }));
          if (stopped || closed) {
            return;
          }
          if (response.status === 204) {
            continue;
          }
          if (!response.ok) {
            throw new Error('poll failed');
          }
          const batch = decodeBatch(new Uint8Array(await response.arrayBuffer()));
          if (batch === undefined) {
            continue;
          }
          if (batch.seq === lastServerSeq + 1) {
            lastServerSeq = batch.seq;
            deliver(batch.messages);
          } else if (batch.seq <= lastServerSeq) {
            // duplicate of a batch already delivered
          }
        } catch {
          if (stopped || closed) {
            return;
          }
          await sleep(50);
        }
      }
    };

    const flushSend = async (): Promise<void> => {
      while (!stopped && !closed) {
        if (unacked === undefined) {
          if (pending.length === 0) {
            return;
          }
          unacked = { seq: nextSeq, messages: pending.splice(0) };
          nextSeq += 1;
        }
        const current = unacked;
        try {
          const response = await post(
            '/send',
            encodeBatch({ seq: current.seq, ack: lastServerSeq, messages: current.messages }),
          );
          if (!response.ok) {
            throw new Error('send failed');
          }
          const ackBody = (await response.json()) as { ack?: unknown };
          if (typeof ackBody.ack === 'number' && ackBody.ack >= current.seq) {
            unacked = undefined;
          }
        } catch {
          if (stopped || closed) {
            return;
          }
          await sleep(50);
        }
      }
    };

    const enqueue = (message: BatchMessage): void => {
      pending.push(message);
      sending = sending.then(flushSend, flushSend);
    };

    void pollLoop();

    return {
      sendControl: (text) => {
        enqueue(encodeControlMessage(text));
      },
      sendApp: (bytes) => {
        enqueue(encodeAppMessage(copyBytes(bytes)));
      },
      close: () => {
        stopped = true;
        void fetch(httpUrl(options.url, path, '/close'), {
          method: 'POST',
          credentials,
          headers: pollingHeaders(),
        });
      },
    };
  };

  return {
    events: Stream.fromPubSub(pubsub),
    connect: () =>
      Effect.tryPromise({
        try: async () => {
          if (closed) {
            throw new ConnectError({ reason: 'closed' });
          }
          if (transport !== undefined && connectionId !== undefined) {
            return;
          }
          try {
            await connectWebSocket();
          } catch {
            if (closed) {
              throw new ConnectError({ reason: 'closed' });
            }
            transport = await connectPolling();
          }
          if (connectionId === undefined) {
            throw new ConnectError({ reason: 'failed' });
          }
          publish(pubsub, { _tag: 'Connected', connectionId });
        },
        catch: (error) => (error instanceof ConnectError ? error : new ConnectError({ reason: 'failed' })),
      }),
    close: () =>
      Effect.sync(() => {
        closed = true;
        const hadConnection = connectionId !== undefined;
        const current = transport;
        dropLocal();
        current?.close();
        if (hadConnection) {
          publish(pubsub, { _tag: 'Disconnected' });
        }
      }),
    join: (roomId) =>
      Effect.callback<void, JoinRefusedError | NotConnectedError>((resume) => {
        const current = requireTransport();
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
        current.sendControl(encodeControl({ type: 'join', roomId }));
      }),
    leave: (roomId) =>
      Effect.suspend(() => {
        const current = requireTransport();
        if (current === undefined) {
          return Effect.fail(new NotConnectedError());
        }
        current.sendControl(encodeControl({ type: 'leave', roomId }));
        rooms.delete(roomId);
        return Effect.void;
      }),
    send: (bytes) =>
      Effect.suspend(() => {
        const current = requireTransport();
        if (current === undefined) {
          return Effect.fail(new NotConnectedError());
        }
        current.sendApp(bytes);
        return Effect.void;
      }),
  };
}
