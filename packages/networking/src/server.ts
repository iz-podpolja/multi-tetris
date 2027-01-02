import { randomBytes, randomUUID } from 'node:crypto';
import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { Effect, PubSub, Schema, Stream } from 'effect';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';
import { AdapterError } from './server/adapter-error';
import { createMemoryBus, type NetworkingBus, type NetworkingBusPayload } from './server/bus';
import { defaultCheckOrigin, headerValue } from './server/origin';
import { createMemoryStore, type NetworkingStore } from './server/store';
import {
  type BatchMessage,
  batchSize,
  decodeBatch,
  encodeAppMessage,
  encodeBatch,
  encodeControlMessage,
  forEachBatchMessage,
} from './shared/batch';
import { copyBytes, encodeControl, parseControl } from './shared/control';
import { MessageTooLargeError } from './shared/errors';
import { connectionIdHeader, connectionSecretHeader } from './shared/headers';
import { resolveLimits, type ServerNetworkingLimits } from './shared/limits';
import { isUnderPath, normalizePath, pathnameOf } from './shared/path';
import { resolveTimers, type ServerNetworkingTimers } from './shared/timers';

export class UnknownConnectionError extends Schema.TaggedError<UnknownConnectionError>()('UnknownConnectionError', {
  connectionId: Schema.String,
}) {}

export {
  createMemoryBus,
  type NetworkingBus,
  type NetworkingBusMessage,
  type NetworkingBusPayload,
} from './server/bus';
export {
  createMemoryStore,
  type LeftRoom,
  type NetworkingStore,
  type StoreConnection,
} from './server/store';
export { AdapterError, MessageTooLargeError };

export type CheckOrigin = (origin: string | undefined, host: string | undefined) => boolean;

export type ConnectionOpened = {
  readonly _tag: 'ConnectionOpened';
  readonly connectionId: string;
};

export type ConnectionClosed = {
  readonly _tag: 'ConnectionClosed';
  readonly connectionId: string;
};

export type MessageReceived = {
  readonly _tag: 'MessageReceived';
  readonly connectionId: string;
  readonly bytes: Uint8Array;
};

export type NetworkingServerEvent = ConnectionOpened | ConnectionClosed | MessageReceived;

export type AuthorizeJoin = (connectionId: string, roomId: string) => boolean;

export type NetworkingTimers = ServerNetworkingTimers;
export type NetworkingLimits = ServerNetworkingLimits;

export type NetworkingServerOptions = {
  readonly httpServer: HttpServer;
  readonly path?: string;
  readonly authorizeJoin: AuthorizeJoin;
  readonly checkOrigin?: CheckOrigin;
  readonly timers?: NetworkingTimers;
  readonly limits?: NetworkingLimits;
  readonly store?: NetworkingStore;
  readonly bus?: NetworkingBus;
};

export type NetworkingServer = {
  readonly events: Stream.Stream<NetworkingServerEvent>;
  start: () => Effect.Effect<void, AdapterError>;
  stop: () => Effect.Effect<void, AdapterError>;
  send: (
    connectionId: string,
    bytes: Uint8Array,
  ) => Effect.Effect<void, UnknownConnectionError | MessageTooLargeError | AdapterError>;
  broadcast: (roomId: string, bytes: Uint8Array) => Effect.Effect<void, MessageTooLargeError | AdapterError>;
};

type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;
type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

type LiveConnection = {
  readonly id: string;
  readonly secret: string;
  sendControl: (message: Parameters<typeof encodeControl>[0]) => void;
  sendApp: (bytes: Uint8Array) => void;
  close: () => void;
  resetSilenceTimer: () => void;
  stopWatching: () => void;
};

type PollingState = {
  outbound: Array<BatchMessage>;
  outboundSeq: number;
  lastClientSeq: number;
  lastClientPollSeq: number;
  lastClientAck: number;
  unacked: { seq: number; bytes: Uint8Array } | undefined;
  held: ServerResponse | undefined;
  heldOrigin: string | undefined;
  holdTimer: ReturnType<typeof setTimeout> | undefined;
  disconnectTimer: ReturnType<typeof setTimeout> | undefined;
};

function publish(pubsub: PubSub.PubSub<NetworkingServerEvent>, event: NetworkingServerEvent): void {
  Effect.runSync(PubSub.publish(pubsub, event));
}

function refuseUpgrade(socket: Duplex): void {
  socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  socket.destroy();
}

function rawBytes(data: RawData): Uint8Array {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (Buffer.isBuffer(data)) {
    return copyBytes(data);
  }
  if (Array.isArray(data)) {
    return copyBytes(Buffer.concat(data));
  }
  return copyBytes(new Uint8Array(data));
}

function sendControl(websocket: WebSocket, message: Parameters<typeof encodeControl>[0]): void {
  if (websocket.readyState === websocket.OPEN) {
    websocket.send(encodeControl(message));
  }
}

function sendBytes(websocket: WebSocket, bytes: Uint8Array): void {
  if (websocket.readyState === websocket.OPEN) {
    websocket.send(copyBytes(bytes), { binary: true });
  }
}

class BodyTooLargeError extends Error {
  override readonly name = 'BodyTooLargeError';
}

function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const declared = Number(headerValue(req.headers['content-length']));
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new BodyTooLargeError());
      return;
    }
    const chunks: Array<Buffer> = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buffer.byteLength;
      if (size > limit) {
        req.resume();
        fail(new BodyTooLargeError());
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(copyBytes(Buffer.concat(chunks)));
    });
    req.on('error', (error) => {
      fail(error);
    });
  });
}

function canWrite(res: ServerResponse): boolean {
  return !res.writableEnded && !res.destroyed;
}

function writeJson(res: ServerResponse, status: number, body: unknown, origin: string | undefined): void {
  if (!canWrite(res)) {
    return;
  }
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
  applyCors(headers, origin);
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function writeBytes(res: ServerResponse, status: number, bytes: Uint8Array, origin: string | undefined): void {
  if (!canWrite(res)) {
    return;
  }
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  applyCors(headers, origin);
  res.writeHead(status, headers);
  res.end(Buffer.from(bytes));
}

function writeEmpty(res: ServerResponse, status: number, origin: string | undefined): void {
  if (!canWrite(res)) {
    return;
  }
  const headers: Record<string, string> = {};
  applyCors(headers, origin);
  res.writeHead(status, headers);
  res.end();
}

function applyCors(headers: Record<string, string>, origin: string | undefined): void {
  if (origin === undefined || origin === '') {
    return;
  }
  headers['access-control-allow-origin'] = origin;
  headers['vary'] = 'Origin';
  headers['access-control-allow-methods'] = 'POST, OPTIONS';
  headers['access-control-allow-headers'] = `content-type, ${connectionIdHeader}, ${connectionSecretHeader}`;
  headers['access-control-allow-credentials'] = 'true';
}

function secretsMatch(expected: string, actual: string | undefined): boolean {
  if (actual === undefined || actual.length !== expected.length) {
    return false;
  }
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return mismatch === 0;
}

export function createNetworkingServer(options: NetworkingServerOptions): NetworkingServer {
  if (typeof options.authorizeJoin !== 'function') {
    throw new TypeError('authorizeJoin is required');
  }
  const path = normalizePath(options.path);
  const checkOrigin = options.checkOrigin ?? defaultCheckOrigin;
  const timers = resolveTimers(options.timers);
  const limits = resolveLimits(options.limits);
  // A polling batch must fit at least one message of the largest allowed size.
  const bodyLimit = Math.max(limits.queueBytes, batchSize([encodeAppMessage(new Uint8Array(0))]) + limits.messageBytes);
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingServerEvent>());
  const connections = new Map<string, LiveConnection>();
  const registering = new Set<string>();
  const polling = new Map<string, PollingState>();
  const store = options.store ?? createMemoryStore();
  const bus = options.bus ?? createMemoryBus();
  const processId = randomUUID();
  const controlQueues = new Map<string, Promise<void>>();

  let started = false;
  let attached = false;
  let previousRequestListeners: Array<RequestListener> = [];
  let previousUpgradeListeners: Array<UpgradeListener> = [];
  let websocketServer: WebSocketServer | undefined;
  let unsubscribeBus: (() => void) | undefined;
  let leaseTimer: ReturnType<typeof setInterval> | undefined;
  let adapterFailure: AdapterError | undefined;

  const rememberAdapterFailure = (error: unknown): AdapterError => {
    const failure =
      error instanceof AdapterError ? error : new AdapterError({ adapter: 'store', reason: 'adapter failed' });
    adapterFailure = failure;
    return failure;
  };

  const throwIfAdapterFailed = (): void => {
    if (adapterFailure !== undefined) {
      const failure = adapterFailure;
      adapterFailure = undefined;
      throw failure;
    }
  };

  const notifyRoomInBackground = (
    roomId: string,
    except: string | undefined,
    message: Parameters<typeof encodeControl>[0],
  ): void => {
    void notifyRoom(roomId, except, message).catch((error: unknown) => {
      rememberAdapterFailure(error);
    });
  };

  const runAdapter = <A>(effect: Effect.Effect<A, AdapterError>): Promise<A> => Effect.runPromise(effect);

  const shareRoom = async (left: string, right: string): Promise<boolean> => {
    const leftRooms = await runAdapter(store.roomsOf(left));
    for (const roomId of leftRooms) {
      const members = await runAdapter(store.members(roomId));
      if (members.includes(right)) {
        return true;
      }
    }
    return false;
  };

  const publishToOwner = async (connectionId: string, payload: NetworkingBusPayload): Promise<void> => {
    const owner = await runAdapter(store.processOf(connectionId));
    if (owner === undefined || owner === processId) {
      return;
    }
    await runAdapter(bus.publish({ processId: owner, payload }));
  };

  const deliverControl = async (connectionId: string, message: Parameters<typeof encodeControl>[0]): Promise<void> => {
    const local = connections.get(connectionId);
    if (local !== undefined) {
      local.sendControl(message);
      return;
    }
    if (message.type === 'memberJoined') {
      await publishToOwner(connectionId, {
        _tag: 'MemberJoined',
        connectionId,
        roomId: message.roomId,
        memberId: message.connectionId,
      });
      return;
    }
    if (message.type === 'memberLeft') {
      await publishToOwner(connectionId, {
        _tag: 'MemberLeft',
        connectionId,
        roomId: message.roomId,
        memberId: message.connectionId,
      });
      return;
    }
    if (message.type === 'signal') {
      await publishToOwner(connectionId, {
        _tag: 'Signal',
        connectionId,
        from: message.from ?? '',
        attempt: message.attempt,
        kind: message.kind,
        sdp: message.sdp,
        candidate: message.candidate,
      });
    }
  };

  const notifyRoom = async (
    roomId: string,
    except: string | undefined,
    message: Parameters<typeof encodeControl>[0],
  ): Promise<void> => {
    const members = await runAdapter(store.members(roomId));
    for (const memberId of members) {
      if (memberId === except) {
        continue;
      }
      await deliverControl(memberId, message);
    }
  };

  const dropLocal = (connectionId: string): LiveConnection | undefined => {
    if (!connections.has(connectionId)) {
      return undefined;
    }
    const state = polling.get(connectionId);
    if (state !== undefined) {
      if (state.holdTimer !== undefined) {
        clearTimeout(state.holdTimer);
      }
      if (state.disconnectTimer !== undefined) {
        clearTimeout(state.disconnectTimer);
      }
      if (state.held !== undefined) {
        writeEmpty(state.held, 204, state.heldOrigin);
      }
      polling.delete(connectionId);
    }
    const live = connections.get(connectionId);
    connections.delete(connectionId);
    controlQueues.delete(connectionId);
    live?.stopWatching();
    return live;
  };

  const dropConnection = async (connectionId: string): Promise<void> => {
    if (!connections.has(connectionId)) {
      return;
    }
    dropLocal(connectionId);
    try {
      const roomsLeft = await runAdapter(store.leaveAllRooms(connectionId));
      await runAdapter(store.removeConnection(connectionId));
      for (const room of roomsLeft) {
        notifyRoomInBackground(room.roomId, undefined, { type: 'memberLeft', roomId: room.roomId, connectionId });
      }
    } catch (error) {
      publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
      throw rememberAdapterFailure(error);
    }
    publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
  };

  const dropConnectionInBackground = (connectionId: string): void => {
    void dropConnection(connectionId).catch(() => {
      // Host observes the store failure on the next send, broadcast, or stop.
    });
  };

  const reapProcess = async (expiredProcessId: string): Promise<void> => {
    const ids = await runAdapter(store.connectionsOf(expiredProcessId));
    for (const connectionId of ids) {
      const roomsLeft = await runAdapter(store.leaveAllRooms(connectionId));
      await runAdapter(store.removeConnection(connectionId));
      for (const room of roomsLeft) {
        await notifyRoom(room.roomId, undefined, { type: 'memberLeft', roomId: room.roomId, connectionId });
      }
    }
    await runAdapter(store.releaseLease(expiredProcessId));
  };

  const dropReapedLocalConnections = async (): Promise<void> => {
    for (const connectionId of [...connections.keys()]) {
      if (registering.has(connectionId)) {
        continue;
      }
      const owner = await runAdapter(store.processOf(connectionId));
      if (owner === processId) {
        continue;
      }
      const live = dropLocal(connectionId);
      live?.close();
      publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
    }
  };

  const renewAndReap = async (): Promise<void> => {
    const expiredBeforeRenew = await runAdapter(store.expiredProcesses());
    if (expiredBeforeRenew.includes(processId)) {
      await dropReapedLocalConnections();
    }
    await runAdapter(store.renewLease(processId, timers.leaseExpireMs));
    const expired = await runAdapter(store.expiredProcesses());
    for (const expiredProcessId of expired) {
      if (expiredProcessId === processId) {
        continue;
      }
      await reapProcess(expiredProcessId);
    }
    await dropReapedLocalConnections();
  };

  const handleBusPayload = (payload: NetworkingBusPayload): void => {
    if (payload._tag === 'Unicast') {
      connections.get(payload.connectionId)?.sendApp(copyBytes(payload.bytes));
      return;
    }
    if (payload._tag === 'Broadcast') {
      const bytes = copyBytes(payload.bytes);
      for (const connectionId of payload.connectionIds) {
        connections.get(connectionId)?.sendApp(bytes);
      }
      return;
    }
    if (payload._tag === 'MemberJoined') {
      connections.get(payload.connectionId)?.sendControl({
        type: 'memberJoined',
        roomId: payload.roomId,
        connectionId: payload.memberId,
      });
      return;
    }
    if (payload._tag === 'MemberLeft') {
      connections.get(payload.connectionId)?.sendControl({
        type: 'memberLeft',
        roomId: payload.roomId,
        connectionId: payload.memberId,
      });
      return;
    }
    if (payload._tag === 'Signal') {
      connections.get(payload.connectionId)?.sendControl({
        type: 'signal',
        from: payload.from,
        attempt: payload.attempt,
        kind: payload.kind,
        sdp: payload.sdp,
        candidate: payload.candidate,
      });
      return;
    }
    const previous = connections.get(payload.connectionId);
    if (previous === undefined || !secretsMatch(previous.secret, payload.secret)) {
      return;
    }
    previous.close();
    dropConnectionInBackground(payload.connectionId);
  };

  const handleControl = async (connectionId: string, text: string): Promise<void> => {
    const connection = connections.get(connectionId);
    if (connection === undefined) {
      return;
    }
    const message = parseControl(text);
    if (message === undefined) {
      return;
    }
    if (message.type === 'join') {
      let allowed = false;
      try {
        allowed = options.authorizeJoin(connectionId, message.roomId);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        connection.sendControl({ type: 'joinRefused', roomId: message.roomId });
        return;
      }
      try {
        const members = await runAdapter(store.joinRoom(connectionId, message.roomId));
        connection.sendControl({ type: 'roster', roomId: message.roomId, connectionIds: members });
        notifyRoomInBackground(message.roomId, connectionId, {
          type: 'memberJoined',
          roomId: message.roomId,
          connectionId,
        });
      } catch (error) {
        rememberAdapterFailure(error);
        connection.close();
        try {
          await dropConnection(connectionId);
        } catch {
          // Host observes the store failure on the next send, broadcast, or stop.
        }
      }
      return;
    }
    if (message.type === 'leave') {
      try {
        if (!(await runAdapter(store.leaveRoom(connectionId, message.roomId)))) {
          return;
        }
        notifyRoomInBackground(message.roomId, undefined, { type: 'memberLeft', roomId: message.roomId, connectionId });
      } catch (error) {
        rememberAdapterFailure(error);
        return;
      }
      return;
    }
    if (message.type === 'dropPrevious') {
      if (message.connectionId === connectionId) {
        return;
      }
      const previous = connections.get(message.connectionId);
      if (previous !== undefined) {
        if (!secretsMatch(previous.secret, message.secret)) {
          return;
        }
        previous.close();
        try {
          await dropConnection(message.connectionId);
        } catch {
          // Host observes the store failure on the next send, broadcast, or stop.
        }
        return;
      }
      try {
        await publishToOwner(message.connectionId, {
          _tag: 'Drop',
          connectionId: message.connectionId,
          secret: message.secret,
        });
      } catch {
        return;
      }
      return;
    }
    if (message.type === 'signal') {
      const targetId = message.to;
      if (targetId === undefined || targetId === connectionId) {
        return;
      }
      try {
        if (!(await shareRoom(connectionId, targetId))) {
          return;
        }
        await deliverControl(targetId, {
          type: 'signal',
          from: connectionId,
          attempt: message.attempt,
          kind: message.kind,
          sdp: message.sdp,
          candidate: message.candidate,
        });
      } catch {
        return;
      }
    }
  };

  const enqueueControl = (connectionId: string, text: string): void => {
    const previous = controlQueues.get(connectionId);
    const next =
      previous === undefined
        ? handleControl(connectionId, text)
        : previous.then(
            () => handleControl(connectionId, text),
            () => handleControl(connectionId, text),
          );
    controlQueues.set(connectionId, next);
    void next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (controlQueues.get(connectionId) === next) {
          controlQueues.delete(connectionId);
        }
      });
  };

  const flushPoll = (connectionId: string, origin: string | undefined): void => {
    const state = polling.get(connectionId);
    if (state === undefined || state.held === undefined) {
      return;
    }
    const res = state.held;
    const corsOrigin = origin ?? state.heldOrigin;
    state.held = undefined;
    state.heldOrigin = undefined;
    if (state.holdTimer !== undefined) {
      clearTimeout(state.holdTimer);
      state.holdTimer = undefined;
    }
    if (state.unacked === undefined) {
      state.outboundSeq += 1;
      const batch = encodeBatch({
        seq: state.outboundSeq,
        ack: state.lastClientSeq,
        messages: state.outbound.splice(0),
      });
      state.unacked = { seq: state.outboundSeq, bytes: batch };
    }
    writeBytes(res, 200, state.unacked.bytes, corsOrigin);
    armPollingDisconnect(connectionId);
  };

  const armPollingDisconnect = (connectionId: string): void => {
    const state = polling.get(connectionId);
    if (state === undefined || state.held !== undefined) {
      return;
    }
    if (state.disconnectTimer !== undefined) {
      clearTimeout(state.disconnectTimer);
    }
    state.disconnectTimer = setTimeout(() => {
      dropConnectionInBackground(connectionId);
    }, timers.disconnectLimitMs);
  };

  const disarmPollingDisconnect = (connectionId: string): void => {
    const state = polling.get(connectionId);
    if (state === undefined || state.disconnectTimer === undefined) {
      return;
    }
    clearTimeout(state.disconnectTimer);
    state.disconnectTimer = undefined;
  };

  const queuedPollingBytes = (state: PollingState): number => {
    let queued = state.unacked?.bytes.byteLength ?? 0;
    for (const message of state.outbound) {
      queued += message.bytes.byteLength;
    }
    if (state.held !== undefined) {
      queued += state.held.writableLength;
    }
    return queued;
  };

  const queuePolling = (connectionId: string, message: BatchMessage): void => {
    const state = polling.get(connectionId);
    if (state === undefined) {
      return;
    }
    if (state.unacked !== undefined) {
      state.outbound.push(message);
      closeIfQueueExceeded(connectionId, queuedPollingBytes(state), () => {
        connections.get(connectionId)?.close();
      });
      return;
    }
    state.outbound.push(message);
    if (state.held !== undefined) {
      flushPoll(connectionId, undefined);
    }
    closeIfQueueExceeded(connectionId, queuedPollingBytes(state), () => {
      connections.get(connectionId)?.close();
    });
  };

  const queuedWebSocketBytes = (websocket: WebSocket, socket: Duplex): number => {
    const kernel = 'writableLength' in socket && typeof socket.writableLength === 'number' ? socket.writableLength : 0;
    return Math.max(websocket.bufferedAmount, kernel);
  };

  const closeIfQueueExceeded = (connectionId: string, queued: number, close: () => void): boolean => {
    if (queued <= limits.queueBytes) {
      return false;
    }
    close();
    dropConnectionInBackground(connectionId);
    return true;
  };

  const openConnection = (kind: 'websocket' | 'polling', websocket?: WebSocket, socket?: Duplex): LiveConnection => {
    const id = randomUUID();
    const secret = randomBytes(32).toString('hex');
    if (kind === 'websocket' && websocket !== undefined && socket !== undefined) {
      if ('setSendBufferSize' in socket && typeof socket.setSendBufferSize === 'function') {
        socket.setSendBufferSize(Math.max(limits.queueBytes, 1));
      }
      let pingTimer: ReturnType<typeof setInterval> | undefined;
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;
      const stopWatching = (): void => {
        if (pingTimer !== undefined) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
        if (silenceTimer !== undefined) {
          clearTimeout(silenceTimer);
          silenceTimer = undefined;
        }
      };
      const resetSilenceTimer = (): void => {
        if (silenceTimer !== undefined) {
          clearTimeout(silenceTimer);
        }
        silenceTimer = setTimeout(() => {
          dropConnectionInBackground(id);
          websocket.close();
        }, timers.disconnectLimitMs);
      };
      const enforceQueue = (): void => {
        closeIfQueueExceeded(id, queuedWebSocketBytes(websocket, socket), () => {
          websocket.close();
        });
      };
      const connection: LiveConnection = {
        id,
        secret,
        sendControl: (message) => {
          sendControl(websocket, message);
          enforceQueue();
        },
        sendApp: (bytes) => {
          sendBytes(websocket, bytes);
          enforceQueue();
        },
        close: () => {
          websocket.close();
        },
        resetSilenceTimer,
        stopWatching,
      };
      connections.set(id, connection);
      resetSilenceTimer();
      pingTimer = setInterval(() => {
        connection.sendControl({ type: 'ping' });
      }, timers.pingIntervalMs);
      return connection;
    }

    const state: PollingState = {
      outbound: [],
      outboundSeq: 0,
      lastClientSeq: 0,
      lastClientPollSeq: 0,
      lastClientAck: 0,
      unacked: undefined,
      held: undefined,
      heldOrigin: undefined,
      holdTimer: undefined,
      disconnectTimer: undefined,
    };
    polling.set(id, state);
    const connection: LiveConnection = {
      id,
      secret,
      sendControl: (message) => {
        queuePolling(id, encodeControlMessage(encodeControl(message)));
      },
      sendApp: (bytes) => {
        queuePolling(id, encodeAppMessage(copyBytes(bytes)));
      },
      close: () => {
        dropConnectionInBackground(id);
      },
      resetSilenceTimer: () => {
        if (state.held !== undefined) {
          disarmPollingDisconnect(id);
          return;
        }
        armPollingDisconnect(id);
      },
      stopWatching: () => {
        if (state.disconnectTimer !== undefined) {
          clearTimeout(state.disconnectTimer);
          state.disconnectTimer = undefined;
        }
      },
    };
    connections.set(id, connection);
    armPollingDisconnect(id);
    return connection;
  };

  const registerConnection = async (connectionId: string): Promise<void> => {
    registering.add(connectionId);
    try {
      await runAdapter(store.addConnection({ connectionId, processId }));
    } finally {
      registering.delete(connectionId);
    }
  };

  const authenticatePolling = (
    req: IncomingMessage,
  ): { readonly connection: LiveConnection; readonly state: PollingState } | undefined => {
    const connectionId = headerValue(req.headers[connectionIdHeader]);
    const secret = headerValue(req.headers[connectionSecretHeader]);
    if (connectionId === undefined || secret === undefined) {
      return undefined;
    }
    const connection = connections.get(connectionId);
    const state = polling.get(connectionId);
    if (connection === undefined || state === undefined || !secretsMatch(connection.secret, secret)) {
      return undefined;
    }
    return { connection, state };
  };

  const handlePolling = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = headerValue(req.headers.origin);
    const host = headerValue(req.headers.host);
    const accepted = checkOrigin(origin, host);
    const corsOrigin = accepted ? origin : undefined;

    if (req.method === 'OPTIONS') {
      if (!accepted) {
        writeEmpty(res, 403, undefined);
        return;
      }
      writeEmpty(res, 204, corsOrigin);
      return;
    }

    if (req.method !== 'POST') {
      writeEmpty(res, 405, corsOrigin);
      return;
    }

    if (!accepted) {
      writeEmpty(res, 403, undefined);
      return;
    }

    const pathname = pathnameOf(req.url);
    const suffix = pathname === path ? '' : pathname.slice(path.length);

    if (suffix === '' || suffix === '/') {
      await readBody(req, bodyLimit);
      const connection = openConnection('polling');
      try {
        await registerConnection(connection.id);
      } catch {
        dropLocal(connection.id);
        writeEmpty(res, 500, corsOrigin);
        return;
      }
      publish(pubsub, { _tag: 'ConnectionOpened', connectionId: connection.id });
      writeJson(
        res,
        200,
        {
          connectionId: connection.id,
          secret: connection.secret,
          pollHoldMs: timers.pollHoldMs,
          batchBytes: bodyLimit,
        },
        corsOrigin,
      );
      return;
    }

    const auth = authenticatePolling(req);
    if (auth === undefined) {
      try {
        await readBody(req, bodyLimit);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          writeEmpty(res, 413, corsOrigin);
          return;
        }
        throw error;
      }
      writeEmpty(res, 403, corsOrigin);
      return;
    }

    if (suffix === '/close') {
      await readBody(req, bodyLimit);
      writeEmpty(res, 204, corsOrigin);
      try {
        await dropConnection(auth.connection.id);
      } catch {
        // Host observes the store failure on the next send, broadcast, or stop.
      }
      return;
    }

    if (suffix === '/send') {
      const body = await readBody(req, bodyLimit);
      const batch = decodeBatch(body);
      if (batch === undefined) {
        writeEmpty(res, 400, corsOrigin);
        return;
      }
      if (auth.state.unacked !== undefined && batch.ack >= auth.state.unacked.seq) {
        auth.state.unacked = undefined;
        auth.state.lastClientAck = batch.ack;
      }
      if (batch.seq === auth.state.lastClientSeq + 1) {
        auth.state.lastClientSeq = batch.seq;
        try {
          await forEachBatchMessage(batch.messages, {
            control: async (text) => {
              await handleControl(auth.connection.id, text);
            },
            app: (bytes) => {
              if (bytes.byteLength > limits.messageBytes) {
                throw new MessageTooLargeError({ byteLength: bytes.byteLength, limit: limits.messageBytes });
              }
              publish(pubsub, {
                _tag: 'MessageReceived',
                connectionId: auth.connection.id,
                bytes: copyBytes(bytes),
              });
            },
          });
        } catch (error) {
          if (error instanceof MessageTooLargeError) {
            writeEmpty(res, 400, corsOrigin);
            try {
              await dropConnection(auth.connection.id);
            } catch {
              // Host observes the store failure on the next send, broadcast, or stop.
            }
            return;
          }
          throw error;
        }
      }
      writeJson(res, 200, { ack: auth.state.lastClientSeq }, corsOrigin);
      if (auth.state.held !== undefined && (auth.state.outbound.length > 0 || auth.state.unacked !== undefined)) {
        flushPoll(auth.connection.id, corsOrigin);
      }
      return;
    }

    if (suffix === '/poll') {
      const body = await readBody(req, bodyLimit);
      const batch = decodeBatch(body);
      if (batch === undefined) {
        writeEmpty(res, 400, corsOrigin);
        return;
      }
      if (batch.seq === auth.state.lastClientPollSeq + 1) {
        auth.state.lastClientPollSeq = batch.seq;
      }
      if (batch.ack >= (auth.state.unacked?.seq ?? 0) && batch.ack > 0) {
        if (auth.state.unacked !== undefined && batch.ack >= auth.state.unacked.seq) {
          auth.state.unacked = undefined;
          auth.state.lastClientAck = batch.ack;
        }
      }
      if (auth.state.held !== undefined) {
        writeEmpty(auth.state.held, 204, auth.state.heldOrigin);
      }
      if (auth.state.holdTimer !== undefined) {
        clearTimeout(auth.state.holdTimer);
      }
      if (auth.state.unacked !== undefined || auth.state.outbound.length > 0) {
        auth.state.held = res;
        auth.state.heldOrigin = corsOrigin;
        disarmPollingDisconnect(auth.connection.id);
        flushPoll(auth.connection.id, corsOrigin);
        return;
      }
      auth.state.held = res;
      auth.state.heldOrigin = corsOrigin;
      disarmPollingDisconnect(auth.connection.id);
      auth.state.holdTimer = setTimeout(() => {
        flushPoll(auth.connection.id, corsOrigin);
      }, timers.pollHoldMs);
      req.on('close', () => {
        if (auth.state.held === res) {
          auth.state.held = undefined;
          auth.state.heldOrigin = undefined;
          if (auth.state.holdTimer !== undefined) {
            clearTimeout(auth.state.holdTimer);
            auth.state.holdTimer = undefined;
          }
          armPollingDisconnect(auth.connection.id);
        }
      });
      return;
    }

    writeEmpty(res, 404, corsOrigin);
  };

  const onRequest: RequestListener = (req, res) => {
    if (isUnderPath(req.url, path)) {
      void handlePolling(req, res).catch((error: unknown) => {
        try {
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            writeEmpty(res, error instanceof BodyTooLargeError ? 413 : 400, undefined);
          }
        } catch {
          // The client already closed the response.
        }
      });
      return;
    }
    for (const listener of previousRequestListeners) {
      listener.call(options.httpServer, req, res);
    }
  };

  const onUpgrade: UpgradeListener = (req, socket, head) => {
    if (!isUnderPath(req.url, path)) {
      for (const listener of previousUpgradeListeners) {
        listener.call(options.httpServer, req, socket, head);
      }
      if (previousUpgradeListeners.length === 0) {
        socket.destroy();
      }
      return;
    }

    const origin = headerValue(req.headers.origin);
    const host = headerValue(req.headers.host);
    if (!checkOrigin(origin, host)) {
      refuseUpgrade(socket);
      return;
    }

    const wss = websocketServer;
    if (wss === undefined) {
      refuseUpgrade(socket);
      return;
    }

    wss.handleUpgrade(req, socket, head, (websocket) => {
      const connection = openConnection('websocket', websocket, socket);
      void (async () => {
        try {
          await registerConnection(connection.id);
        } catch {
          websocket.close();
          dropLocal(connection.id);
          return;
        }
        publish(pubsub, { _tag: 'ConnectionOpened', connectionId: connection.id });
        sendControl(websocket, { type: 'connected', connectionId: connection.id, secret: connection.secret });
        websocket.on('message', (data, isBinary) => {
          if (!connections.has(connection.id)) {
            return;
          }
          connection.resetSilenceTimer();
          if (isBinary) {
            const bytes = rawBytes(data);
            if (bytes.byteLength > limits.messageBytes) {
              websocket.close();
              dropConnectionInBackground(connection.id);
              return;
            }
            publish(pubsub, { _tag: 'MessageReceived', connectionId: connection.id, bytes });
            return;
          }
          const text = typeof data === 'string' ? data : rawBytes(data);
          enqueueControl(connection.id, typeof text === 'string' ? text : new TextDecoder().decode(text));
        });
        websocket.on('error', () => {
          websocket.close();
          dropConnectionInBackground(connection.id);
        });
        websocket.on('close', () => {
          dropConnectionInBackground(connection.id);
        });
      })();
    });
  };

  const detach = (): void => {
    if (!attached) {
      return;
    }
    attached = false;
    options.httpServer.removeListener('request', onRequest);
    options.httpServer.removeListener('upgrade', onUpgrade);
    for (const listener of previousRequestListeners) {
      options.httpServer.on('request', listener);
    }
    for (const listener of previousUpgradeListeners) {
      options.httpServer.on('upgrade', listener);
    }
    previousRequestListeners = [];
    previousUpgradeListeners = [];
  };

  return {
    events: Stream.fromPubSub(pubsub),
    start: () =>
      Effect.tryPromise({
        try: async () => {
          if (started) {
            return;
          }
          started = true;
          adapterFailure = undefined;
          websocketServer = new WebSocketServer({
            noServer: true,
            maxPayload: Math.max(limits.messageBytes, limits.queueBytes),
          });
          previousRequestListeners = options.httpServer.listeners('request') as Array<RequestListener>;
          previousUpgradeListeners = options.httpServer.listeners('upgrade') as Array<UpgradeListener>;
          options.httpServer.removeAllListeners('request');
          options.httpServer.removeAllListeners('upgrade');
          options.httpServer.on('request', onRequest);
          options.httpServer.on('upgrade', onUpgrade);
          attached = true;
          unsubscribeBus = await runAdapter(bus.subscribe(processId, handleBusPayload));
          await renewAndReap();
          leaseTimer = setInterval(() => {
            void renewAndReap().catch((error: unknown) => {
              rememberAdapterFailure(error);
            });
          }, timers.leaseRenewMs);
          leaseTimer.unref();
        },
        catch: (error) => {
          started = false;
          if (leaseTimer !== undefined) {
            clearInterval(leaseTimer);
            leaseTimer = undefined;
          }
          unsubscribeBus?.();
          unsubscribeBus = undefined;
          websocketServer?.close();
          websocketServer = undefined;
          detach();
          return error instanceof AdapterError ? error : new AdapterError({ adapter: 'store', reason: 'start failed' });
        },
      }),
    stop: () =>
      Effect.tryPromise({
        try: async () => {
          if (!started) {
            return;
          }
          started = false;
          if (leaseTimer !== undefined) {
            clearInterval(leaseTimer);
            leaseTimer = undefined;
          }
          unsubscribeBus?.();
          unsubscribeBus = undefined;
          try {
            for (const connectionId of [...connections.keys()]) {
              const connection = connections.get(connectionId);
              try {
                await dropConnection(connectionId);
              } catch {
                // Continue closing remaining Connections, then surface the store failure.
              }
              connection?.close();
            }
            throwIfAdapterFailed();
            await runAdapter(store.releaseLease(processId));
          } finally {
            websocketServer?.close();
            websocketServer = undefined;
            detach();
          }
        },
        catch: (error) =>
          error instanceof AdapterError ? error : new AdapterError({ adapter: 'store', reason: 'stop failed' }),
      }),
    send: (connectionId, bytes) =>
      Effect.tryPromise({
        try: async () => {
          throwIfAdapterFailed();
          if (bytes.byteLength > limits.messageBytes) {
            throw new MessageTooLargeError({ byteLength: bytes.byteLength, limit: limits.messageBytes });
          }
          const local = connections.get(connectionId);
          if (local !== undefined) {
            local.sendApp(bytes);
            return;
          }
          const owner = await runAdapter(store.processOf(connectionId));
          if (owner === undefined) {
            throw new UnknownConnectionError({ connectionId });
          }
          if (owner === processId) {
            throw new UnknownConnectionError({ connectionId });
          }
          await runAdapter(
            bus.publish({
              processId: owner,
              payload: { _tag: 'Unicast', connectionId, bytes: copyBytes(bytes) },
            }),
          );
        },
        catch: (error) => {
          if (
            error instanceof UnknownConnectionError ||
            error instanceof MessageTooLargeError ||
            error instanceof AdapterError
          ) {
            return error;
          }
          return new AdapterError({ adapter: 'bus', reason: 'send failed' });
        },
      }),
    broadcast: (roomId, bytes) =>
      Effect.tryPromise({
        try: async () => {
          throwIfAdapterFailed();
          if (bytes.byteLength > limits.messageBytes) {
            throw new MessageTooLargeError({ byteLength: bytes.byteLength, limit: limits.messageBytes });
          }
          const members = await runAdapter(store.members(roomId));
          const remote = new Map<string, Array<string>>();
          for (const memberId of members) {
            const local = connections.get(memberId);
            if (local !== undefined) {
              local.sendApp(bytes);
              continue;
            }
            const owner = await runAdapter(store.processOf(memberId));
            if (owner === undefined || owner === processId) {
              continue;
            }
            const ids = remote.get(owner) ?? [];
            ids.push(memberId);
            remote.set(owner, ids);
          }
          for (const [owner, connectionIds] of remote) {
            await runAdapter(
              bus.publish({
                processId: owner,
                payload: { _tag: 'Broadcast', roomId, connectionIds, bytes: copyBytes(bytes) },
              }),
            );
          }
        },
        catch: (error) => {
          if (error instanceof MessageTooLargeError || error instanceof AdapterError) {
            return error;
          }
          return new AdapterError({ adapter: 'bus', reason: 'broadcast failed' });
        },
      }),
  };
}
