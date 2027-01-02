import { Effect, PubSub, Schema, Stream } from 'effect';
import { createMesh, defaultIceServers, type Mesh } from './client/mesh';
import {
  type BatchMessage,
  batchSize,
  decodeBatch,
  encodeAppMessage,
  encodeBatch,
  encodeControlMessage,
  forEachBatchMessage,
} from './shared/batch';
import { copyBytes, encodeControl, parseControl, type SignalControl } from './shared/control';
import { MessageTooLargeError } from './shared/errors';
import { connectionIdHeader, connectionSecretHeader } from './shared/headers';
import {
  type ClientNetworkingLimits,
  resolveLimits,
  resolveP2pMessageBytes,
  resolvePeerQueueBytes,
} from './shared/limits';
import { normalizePath } from './shared/path';
import { type ClientNetworkingTimers, resolveTimers } from './shared/timers';

export class ConnectError extends Schema.TaggedError<ConnectError>()('ConnectError', {
  reason: Schema.String,
}) {}

export class JoinRefusedError extends Schema.TaggedError<JoinRefusedError>()('JoinRefusedError', {
  roomId: Schema.String,
}) {}

export class NotConnectedError extends Schema.TaggedError<NotConnectedError>()('NotConnectedError', {}) {}

export class PeerUnavailableError extends Schema.TaggedError<PeerUnavailableError>()('PeerUnavailableError', {
  connectionId: Schema.String,
}) {}

export { MessageTooLargeError };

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

export type RoomRejoinRefused = {
  readonly _tag: 'RoomRejoinRefused';
  readonly roomId: string;
};

export type PeerOpened = {
  readonly _tag: 'PeerOpened';
  readonly connectionId: string;
};

export type PeerLost = {
  readonly _tag: 'PeerLost';
  readonly connectionId: string;
};

export type PeerMessageReceived = {
  readonly _tag: 'PeerMessageReceived';
  readonly connectionId: string;
  readonly bytes: Uint8Array;
};

export type NetworkingClientEvent =
  | Connected
  | Disconnected
  | RosterChanged
  | MessageReceived
  | RoomRejoinRefused
  | PeerOpened
  | PeerLost
  | PeerMessageReceived;

export type NetworkingTimers = ClientNetworkingTimers;
export type NetworkingLimits = ClientNetworkingLimits;

export type NetworkingClientOptions = {
  readonly url: string;
  readonly path?: string;
  readonly sendCookies?: boolean;
  readonly iceServers?: ReadonlyArray<RTCIceServer>;
  readonly timers?: NetworkingTimers;
  readonly limits?: NetworkingLimits;
};

export type NetworkingClient = {
  readonly events: Stream.Stream<NetworkingClientEvent>;
  connect: () => Effect.Effect<void, ConnectError>;
  close: () => Effect.Effect<void>;
  join: (roomId: string) => Effect.Effect<void, JoinRefusedError | NotConnectedError>;
  leave: (roomId: string) => Effect.Effect<void, NotConnectedError>;
  send: (bytes: Uint8Array) => Effect.Effect<void, NotConnectedError | MessageTooLargeError>;
  sendToPeer: (
    connectionId: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, NotConnectedError | PeerUnavailableError | MessageTooLargeError>;
};

type PendingJoin = {
  readonly succeed: () => void;
  readonly fail: (error: JoinRefusedError | NotConnectedError) => void;
  readonly cancel: () => void;
};

type Transport = {
  sendControl: (text: string) => void;
  sendApp: (bytes: Uint8Array) => void;
  close: () => void;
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
  const timers = resolveTimers(options.timers);
  const limits = resolveLimits(options.limits);
  const iceServers = options.iceServers ?? defaultIceServers;
  const p2pMessageBytes = resolveP2pMessageBytes(options.limits);
  const peerQueueBytes = resolvePeerQueueBytes(options.limits);
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingClientEvent>());
  const pendingSignals = new Map<string, Array<SignalControl>>();

  let closed = false;
  let everConnected = false;
  let reconnecting = false;
  let connectInFlight: Promise<void> | undefined;
  let connectionId: string | undefined;
  let secret: string | undefined;
  let previousConnectionId: string | undefined;
  let previousSecret: string | undefined;
  let transport: Transport | undefined;
  let reconnectBackoffMs = timers.reconnectInitialMaxMs;
  let reconnectDelayRandom = true;
  let connectedAt = 0;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  const rooms = new Map<string, Set<string>>();
  const desiredRooms = new Set<string>();
  const rejoiningRooms = new Set<string>();
  const pendingJoins = new Map<string, Array<PendingJoin>>();

  const sharesRoomWith = (peerId: string): boolean => {
    for (const members of rooms.values()) {
      if (members.has(peerId)) {
        return true;
      }
    }
    return false;
  };

  const meshPeers = (): Array<string> => {
    const ids = new Set<string>();
    for (const members of rooms.values()) {
      for (const id of members) {
        if (id !== connectionId) {
          ids.add(id);
        }
      }
    }
    return [...ids];
  };

  const mesh: Mesh = createMesh({
    iceServers,
    p2pMessageBytes,
    peerQueueBytes,
    sendSignal: (to, signal) => {
      transport?.sendControl(
        encodeControl({
          type: 'signal',
          to,
          attempt: signal.attempt,
          kind: signal.kind,
          sdp: signal.sdp,
          candidate: signal.candidate,
        }),
      );
    },
    onPeerOpened: (peerId) => {
      publish(pubsub, { _tag: 'PeerOpened', connectionId: peerId });
    },
    onPeerLost: (peerId) => {
      publish(pubsub, { _tag: 'PeerLost', connectionId: peerId });
    },
    onPeerMessage: (peerId, bytes) => {
      publish(pubsub, { _tag: 'PeerMessageReceived', connectionId: peerId, bytes });
    },
  });

  const flushPendingSignals = (peerId: string): void => {
    const pending = pendingSignals.get(peerId);
    if (pending === undefined) {
      return;
    }
    pendingSignals.delete(peerId);
    for (const signal of pending) {
      mesh.handleSignal(peerId, {
        attempt: signal.attempt,
        kind: signal.kind,
        sdp: signal.sdp,
        candidate: signal.candidate,
      });
    }
  };

  const syncMesh = (): void => {
    mesh.setLocalId(connectionId);
    if (connectionId === undefined) {
      mesh.reset();
      pendingSignals.clear();
      return;
    }
    mesh.syncPeers(meshPeers());
    for (const peerId of meshPeers()) {
      flushPendingSignals(peerId);
    }
  };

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

  const cancelJoins = (roomId: string): void => {
    const pending = pendingJoins.get(roomId) ?? [];
    pendingJoins.delete(roomId);
    for (const join of pending) {
      join.cancel();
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
    rejoiningRooms.clear();
    pendingSignals.clear();
    mesh.reset();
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
        if (
          !desiredRooms.has(message.roomId) &&
          !pendingJoins.has(message.roomId) &&
          !rejoiningRooms.has(message.roomId)
        ) {
          return undefined;
        }
        rooms.set(message.roomId, new Set(message.connectionIds));
        emitRoster(message.roomId);
        desiredRooms.add(message.roomId);
        rejoiningRooms.delete(message.roomId);
        settleJoins(message.roomId, 'ok');
        syncMesh();
        return undefined;
      }
      case 'memberJoined': {
        const members = rooms.get(message.roomId) ?? new Set<string>();
        members.add(message.connectionId);
        rooms.set(message.roomId, members);
        emitRoster(message.roomId);
        syncMesh();
        return undefined;
      }
      case 'memberLeft': {
        const members = rooms.get(message.roomId);
        if (members !== undefined) {
          members.delete(message.connectionId);
          emitRoster(message.roomId);
          syncMesh();
        }
        return undefined;
      }
      case 'signal': {
        const from = message.from;
        if (from === undefined) {
          return undefined;
        }
        if (!sharesRoomWith(from)) {
          const pending = pendingSignals.get(from) ?? [];
          pending.push(message);
          pendingSignals.set(from, pending);
          return undefined;
        }
        mesh.handleSignal(from, {
          attempt: message.attempt,
          kind: message.kind,
          sdp: message.sdp,
          candidate: message.candidate,
        });
        return undefined;
      }
      case 'joinRefused':
        if (rejoiningRooms.has(message.roomId)) {
          rejoiningRooms.delete(message.roomId);
          desiredRooms.delete(message.roomId);
          publish(pubsub, { _tag: 'RoomRejoinRefused', roomId: message.roomId });
          return undefined;
        }
        settleJoins(message.roomId, new JoinRefusedError({ roomId: message.roomId }));
        return undefined;
      case 'ping':
        transport?.sendControl(encodeControl({ type: 'pong' }));
        return undefined;
      default:
        return undefined;
    }
  };

  const handleApp = (bytes: Uint8Array): void => {
    if (bytes.byteLength > limits.messageBytes) {
      transport?.close();
      loseConnection();
      return;
    }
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
      let socketTransport: Transport | undefined;
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        socket = new WebSocket(wsUrl);
      } catch {
        reject(new Error('failed'));
        return;
      }
      socket.binaryType = 'arraybuffer';

      const clearSilence = (): void => {
        if (silenceTimer !== undefined) {
          clearTimeout(silenceTimer);
          silenceTimer = undefined;
        }
      };

      const resetSilenceTimer = (): void => {
        clearSilence();
        silenceTimer = setTimeout(() => {
          socket.close();
        }, timers.disconnectLimitMs);
      };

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
      }, timers.websocketWaitMs);

      socket.addEventListener('error', () => {
        finish(new Error('failed'));
      });
      socket.addEventListener('close', () => {
        clearSilence();
        if (!settled) {
          finish(new Error('failed'));
          return;
        }
        if (socketTransport !== undefined && transport === socketTransport && connectionId !== undefined) {
          loseConnection();
        }
      });
      socket.addEventListener('message', (event) => {
        if (settled) {
          resetSilenceTimer();
        }
        if (typeof event.data === 'string') {
          const opened = handleControl(event.data);
          if (opened !== undefined && !settled) {
            if (closed) {
              settled = true;
              clearTimeout(timer);
              socket.close();
              reject(new Error('closed'));
              return;
            }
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
            socketTransport = nextTransport;
            transport = nextTransport;
            resetSilenceTimer();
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
    const openController = new AbortController();
    const openTimer = setTimeout(() => {
      openController.abort();
    }, timers.websocketWaitMs);
    let opened: Response;
    try {
      opened = await fetch(httpUrl(options.url, path), {
        method: 'POST',
        credentials,
        signal: openController.signal,
      });
    } finally {
      clearTimeout(openTimer);
    }
    if (!opened.ok) {
      throw new Error('failed');
    }
    const body = (await opened.json()) as {
      connectionId?: unknown;
      secret?: unknown;
      pollHoldMs?: unknown;
      batchBytes?: unknown;
    };
    if (typeof body.connectionId !== 'string' || body.connectionId === '' || typeof body.secret !== 'string') {
      throw new Error('failed');
    }
    connectionId = body.connectionId;
    secret = body.secret;
    const pollHoldMs =
      typeof body.pollHoldMs === 'number' && Number.isFinite(body.pollHoldMs) && body.pollHoldMs >= 0
        ? body.pollHoldMs
        : timers.pollHoldMs;
    const batchBytes =
      typeof body.batchBytes === 'number' && Number.isFinite(body.batchBytes) && body.batchBytes >= 0
        ? body.batchBytes
        : limits.queueBytes;
    const silenceLimitMs = pollHoldMs + timers.disconnectLimitMs;

    let stopped = false;
    let nextSeq = 1;
    let nextPollSeq = 1;
    let lastServerSeq = 0;
    let lastHeard = Date.now();
    let sending = Promise.resolve();
    const pending: Array<BatchMessage> = [];
    let unacked: { seq: number; messages: Array<BatchMessage> } | undefined;
    let unackedPoll: { seq: number } | undefined;

    const post = async (suffix: string, payload: Uint8Array, timeoutMs?: number): Promise<Response> => {
      if (timeoutMs === undefined) {
        return fetch(httpUrl(options.url, path, suffix), {
          method: 'POST',
          credentials,
          headers: pollingHeaders(),
          body: copyBytes(payload),
        });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
      try {
        return await fetch(httpUrl(options.url, path, suffix), {
          method: 'POST',
          credentials,
          headers: pollingHeaders(),
          body: copyBytes(payload),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    const deliver = (messages: ReadonlyArray<BatchMessage>): void => {
      void forEachBatchMessage(messages, {
        control: (text) => {
          handleControl(text);
        },
        app: (bytes) => {
          handleApp(bytes);
        },
      });
    };

    const pollLoop = async (): Promise<void> => {
      while (!stopped && !closed) {
        const remainingMs = silenceLimitMs - (Date.now() - lastHeard);
        if (remainingMs <= 0) {
          return;
        }
        if (unackedPoll === undefined) {
          unackedPoll = { seq: nextPollSeq };
          nextPollSeq += 1;
        }
        try {
          const response = await post(
            '/poll',
            encodeBatch({ seq: unackedPoll.seq, ack: lastServerSeq, messages: [] }),
            remainingMs,
          );
          if (stopped || closed) {
            return;
          }
          if (response.status === 403) {
            return;
          }
          if (response.status === 204) {
            lastHeard = Date.now();
            unackedPoll = undefined;
            continue;
          }
          if (!response.ok) {
            throw new Error('poll failed');
          }
          const batch = decodeBatch(new Uint8Array(await response.arrayBuffer()));
          lastHeard = Date.now();
          unackedPoll = undefined;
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
          if (Date.now() - lastHeard >= silenceLimitMs) {
            return;
          }
          await sleep(50);
        }
      }
    };

    const nextBatchLength = (): number => {
      let size = batchSize([]);
      let count = 0;
      for (const message of pending) {
        size += batchSize([message]) - batchSize([]);
        if (count > 0 && size > batchBytes) {
          break;
        }
        count += 1;
      }
      return count;
    };

    const flushSend = async (): Promise<void> => {
      while (!stopped && !closed) {
        if (unacked === undefined) {
          if (pending.length === 0) {
            return;
          }
          unacked = { seq: nextSeq, messages: pending.splice(0, nextBatchLength()) };
          nextSeq += 1;
        }
        const current = unacked;
        try {
          const response = await post(
            '/send',
            encodeBatch({ seq: current.seq, ack: lastServerSeq, messages: current.messages }),
          );
          if (response.status === 403) {
            loseConnection();
            return;
          }
          if (!response.ok) {
            throw new Error('send failed');
          }
          const ackBody = (await response.json()) as { ack?: unknown };
          lastHeard = Date.now();
          if (typeof ackBody.ack === 'number' && ackBody.ack >= current.seq) {
            unacked = undefined;
          }
        } catch {
          if (stopped || closed) {
            return;
          }
          if (Date.now() - lastHeard >= silenceLimitMs) {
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

    const watchPolling = async (): Promise<void> => {
      await pollLoop();
      stopped = true;
      if (!closed && connectionId !== undefined && transport !== undefined) {
        loseConnection();
      }
    };

    void watchPolling();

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

  const openTransport = async (): Promise<void> => {
    try {
      await connectWebSocket();
    } catch {
      if (closed) {
        throw new ConnectError({ reason: 'closed' });
      }
      transport = await connectPolling();
    }
    if (closed) {
      transport?.close();
      dropLocal();
      throw new ConnectError({ reason: 'closed' });
    }
    if (connectionId === undefined) {
      throw new ConnectError({ reason: 'failed' });
    }
  };

  const clearStableTimer = (): void => {
    if (stableTimer !== undefined) {
      clearTimeout(stableTimer);
      stableTimer = undefined;
    }
  };

  const markConnected = (): void => {
    connectedAt = Date.now();
    clearStableTimer();
    stableTimer = setTimeout(() => {
      reconnectBackoffMs = timers.reconnectInitialMaxMs;
      reconnectDelayRandom = true;
    }, timers.reconnectStableMs);
  };

  const nextReconnectDelayMs = (): number => {
    if (reconnectDelayRandom) {
      reconnectDelayRandom = false;
      return Math.floor(Math.random() * (timers.reconnectInitialMaxMs + 1));
    }
    reconnectBackoffMs = Math.min(reconnectBackoffMs * 2, timers.reconnectMaxDelayMs);
    return reconnectBackoffMs;
  };

  const reconnectLoop = async (): Promise<void> => {
    if (reconnecting) {
      return;
    }
    reconnecting = true;
    try {
      while (!closed) {
        await sleep(nextReconnectDelayMs());
        if (closed) {
          return;
        }
        try {
          await openTransport();
          if (closed || connectionId === undefined) {
            transport?.close();
            dropLocal();
            return;
          }
          markConnected();
          mesh.setLocalId(connectionId);
          publish(pubsub, { _tag: 'Connected', connectionId });
          rejoinRooms();
          dropPreviousConnection();
          return;
        } catch {
          dropLocal();
        }
      }
    } finally {
      reconnecting = false;
    }
  };

  const rejoinRooms = (): void => {
    const current = transport;
    if (current === undefined) {
      return;
    }
    rejoiningRooms.clear();
    for (const roomId of desiredRooms) {
      rejoiningRooms.add(roomId);
      current.sendControl(encodeControl({ type: 'join', roomId }));
    }
  };

  const dropPreviousConnection = (): void => {
    const current = transport;
    if (current === undefined || previousConnectionId === undefined || previousSecret === undefined) {
      return;
    }
    current.sendControl(
      encodeControl({ type: 'dropPrevious', connectionId: previousConnectionId, secret: previousSecret }),
    );
    previousConnectionId = undefined;
    previousSecret = undefined;
  };

  const loseConnection = (): void => {
    if (closed || connectionId === undefined) {
      return;
    }
    const stayedUp = connectedAt !== 0 && Date.now() - connectedAt >= timers.reconnectStableMs;
    clearStableTimer();
    if (stayedUp) {
      reconnectBackoffMs = timers.reconnectInitialMaxMs;
      reconnectDelayRandom = true;
    }
    previousConnectionId = connectionId;
    previousSecret = secret;
    dropLocal();
    publish(pubsub, { _tag: 'Disconnected' });
    if (everConnected) {
      void reconnectLoop();
    }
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
          if (connectInFlight !== undefined) {
            await connectInFlight;
            return;
          }
          if (reconnecting) {
            while (reconnecting && !closed && (transport === undefined || connectionId === undefined)) {
              await sleep(20);
            }
            if (closed) {
              throw new ConnectError({ reason: 'closed' });
            }
            if (transport !== undefined && connectionId !== undefined) {
              return;
            }
          }
          connectInFlight = (async () => {
            await openTransport();
            if (closed) {
              transport?.close();
              dropLocal();
              throw new ConnectError({ reason: 'closed' });
            }
            everConnected = true;
            if (connectionId === undefined) {
              throw new ConnectError({ reason: 'failed' });
            }
            markConnected();
            mesh.setLocalId(connectionId);
            publish(pubsub, { _tag: 'Connected', connectionId });
          })();
          try {
            await connectInFlight;
          } finally {
            connectInFlight = undefined;
          }
        },
        catch: (error) => (error instanceof ConnectError ? error : new ConnectError({ reason: 'failed' })),
      }),
    close: () =>
      Effect.sync(() => {
        closed = true;
        clearStableTimer();
        const hadConnection = connectionId !== undefined;
        const current = transport;
        dropLocal();
        mesh.closeAll();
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
          cancel: () => {
            resume(Effect.interrupt);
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
        desiredRooms.delete(roomId);
        rejoiningRooms.delete(roomId);
        cancelJoins(roomId);
        syncMesh();
        return Effect.void;
      }),
    send: (bytes): Effect.Effect<void, NotConnectedError | MessageTooLargeError> =>
      Effect.suspend((): Effect.Effect<void, NotConnectedError | MessageTooLargeError> => {
        const current = requireTransport();
        if (current === undefined) {
          return Effect.fail(new NotConnectedError());
        }
        if (bytes.byteLength > limits.messageBytes) {
          return Effect.fail(new MessageTooLargeError({ byteLength: bytes.byteLength, limit: limits.messageBytes }));
        }
        current.sendApp(bytes);
        return Effect.void;
      }),
    sendToPeer: (peerId, bytes) =>
      Effect.suspend((): Effect.Effect<void, NotConnectedError | PeerUnavailableError | MessageTooLargeError> => {
        if (requireTransport() === undefined) {
          return Effect.fail(new NotConnectedError());
        }
        const result = mesh.send(peerId, bytes);
        if (result === 'too-large') {
          return Effect.fail(new MessageTooLargeError({ byteLength: bytes.byteLength, limit: p2pMessageBytes }));
        }
        if (result === 'unavailable') {
          return Effect.fail(new PeerUnavailableError({ connectionId: peerId }));
        }
        return Effect.void;
      }),
  };
}
