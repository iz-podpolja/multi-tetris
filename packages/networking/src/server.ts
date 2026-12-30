import { randomBytes, randomUUID } from 'node:crypto';
import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { Effect, PubSub, Schema, Stream } from 'effect';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';
import { defaultCheckOrigin, headerValue } from './server/origin';
import { createRoomRegistry } from './server/rooms';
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
import { resolveLimits } from './shared/limits';
import { isUnderPath, normalizePath, pathnameOf } from './shared/path';
import { resolveTimers } from './shared/timers';

export class UnknownConnectionError extends Schema.TaggedError<UnknownConnectionError>()('UnknownConnectionError', {
  connectionId: Schema.String,
}) {}

export class MessageTooLargeError extends Schema.TaggedError<MessageTooLargeError>()('MessageTooLargeError', {
  byteLength: Schema.Number,
  limit: Schema.Number,
}) {}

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

export type NetworkingTimers = {
  readonly pingIntervalMs?: number;
  readonly disconnectLimitMs?: number;
  readonly pollHoldMs?: number;
  readonly websocketWaitMs?: number;
  readonly reconnectInitialMaxMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly reconnectStableMs?: number;
};

export type NetworkingLimits = {
  readonly messageBytes?: number;
  readonly queueBytes?: number;
};

export type NetworkingServerOptions = {
  readonly httpServer: HttpServer;
  readonly path?: string;
  readonly authorizeJoin: AuthorizeJoin;
  readonly checkOrigin?: CheckOrigin;
  readonly timers?: NetworkingTimers;
  readonly limits?: NetworkingLimits;
};

export type NetworkingServer = {
  readonly events: Stream.Stream<NetworkingServerEvent>;
  start: () => Effect.Effect<void>;
  stop: () => Effect.Effect<void>;
  send: (connectionId: string, bytes: Uint8Array) => Effect.Effect<void, UnknownConnectionError | MessageTooLargeError>;
  broadcast: (roomId: string, bytes: Uint8Array) => Effect.Effect<void, MessageTooLargeError>;
};

type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;
type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

type LiveConnection = {
  readonly id: string;
  readonly secret: string;
  sendControl: (message: Parameters<typeof encodeControl>[0]) => void;
  sendApp: (bytes: Uint8Array) => void;
  close: () => void;
  touch: () => void;
  stopWatching: () => void;
};

type PollingState = {
  outbound: Array<BatchMessage>;
  outboundSeq: number;
  lastClientSeq: number;
  lastClientAck: number;
  unacked: { seq: number; bytes: Uint8Array } | undefined;
  held: ServerResponse | undefined;
  heldOrigin: string | undefined;
  holdTimer: ReturnType<typeof setTimeout> | undefined;
  disconnectTimer: ReturnType<typeof setTimeout> | undefined;
};

const connectionIdHeader = 'x-networking-connection-id';
const connectionSecretHeader = 'x-networking-connection-secret';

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

function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => {
      resolve(copyBytes(Buffer.concat(chunks)));
    });
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown, origin: string | undefined): void {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
  applyCors(headers, origin);
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function writeBytes(res: ServerResponse, status: number, bytes: Uint8Array, origin: string | undefined): void {
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  applyCors(headers, origin);
  res.writeHead(status, headers);
  res.end(Buffer.from(bytes));
}

function writeEmpty(res: ServerResponse, status: number, origin: string | undefined): void {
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
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingServerEvent>());
  const connections = new Map<string, LiveConnection>();
  const polling = new Map<string, PollingState>();
  const rooms = createRoomRegistry();

  let started = false;
  let previousRequestListeners: Array<RequestListener> = [];
  let previousUpgradeListeners: Array<UpgradeListener> = [];
  let websocketServer: WebSocketServer | undefined;

  const shareRoom = (left: string, right: string): boolean => {
    for (const roomId of rooms.roomsOf(left)) {
      if (rooms.members(roomId).includes(right)) {
        return true;
      }
    }
    return false;
  };

  const notifyRoom = (
    roomId: string,
    except: string | undefined,
    message: Parameters<typeof encodeControl>[0],
  ): void => {
    for (const memberId of rooms.members(roomId)) {
      if (memberId === except) {
        continue;
      }
      connections.get(memberId)?.sendControl(message);
    }
  };

  const dropConnection = (connectionId: string): void => {
    if (!connections.has(connectionId)) {
      return;
    }
    const left = rooms.leaveAll(connectionId);
    const state = polling.get(connectionId);
    if (state !== undefined) {
      if (state.holdTimer !== undefined) {
        clearTimeout(state.holdTimer);
      }
      if (state.disconnectTimer !== undefined) {
        clearTimeout(state.disconnectTimer);
      }
      if (state.held !== undefined && !state.held.writableEnded) {
        writeEmpty(state.held, 204, state.heldOrigin);
      }
      polling.delete(connectionId);
    }
    const live = connections.get(connectionId);
    connections.delete(connectionId);
    live?.stopWatching();
    for (const room of left) {
      notifyRoom(room.roomId, undefined, { type: 'memberLeft', roomId: room.roomId, connectionId });
    }
    publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
  };

  const handleControl = (connectionId: string, text: string): void => {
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
      const members = rooms.join(connectionId, message.roomId);
      connection.sendControl({ type: 'roster', roomId: message.roomId, connectionIds: members });
      notifyRoom(message.roomId, connectionId, {
        type: 'memberJoined',
        roomId: message.roomId,
        connectionId,
      });
      return;
    }
    if (message.type === 'leave') {
      if (!rooms.leave(connectionId, message.roomId)) {
        return;
      }
      notifyRoom(message.roomId, undefined, { type: 'memberLeft', roomId: message.roomId, connectionId });
      return;
    }
    if (message.type === 'dropPrevious') {
      if (message.connectionId === connectionId) {
        return;
      }
      const previous = connections.get(message.connectionId);
      if (previous === undefined || !secretsMatch(previous.secret, message.secret)) {
        return;
      }
      previous.close();
      dropConnection(message.connectionId);
      return;
    }
    if (message.type === 'signal') {
      const targetId = message.to;
      if (targetId === undefined || targetId === connectionId) {
        return;
      }
      if (!shareRoom(connectionId, targetId)) {
        return;
      }
      connections.get(targetId)?.sendControl({
        type: 'signal',
        from: connectionId,
        attempt: message.attempt,
        kind: message.kind,
        sdp: message.sdp,
        candidate: message.candidate,
      });
    }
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
      dropConnection(connectionId);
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
    dropConnection(connectionId);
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
      const touch = (): void => {
        if (silenceTimer !== undefined) {
          clearTimeout(silenceTimer);
        }
        silenceTimer = setTimeout(() => {
          dropConnection(id);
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
        touch,
        stopWatching,
      };
      connections.set(id, connection);
      touch();
      pingTimer = setInterval(() => {
        connection.sendControl({ type: 'ping' });
      }, timers.pingIntervalMs);
      return connection;
    }

    const state: PollingState = {
      outbound: [],
      outboundSeq: 0,
      lastClientSeq: 0,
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
        dropConnection(id);
      },
      touch: () => {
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
      await readBody(req);
      const connection = openConnection('polling');
      publish(pubsub, { _tag: 'ConnectionOpened', connectionId: connection.id });
      writeJson(
        res,
        200,
        { connectionId: connection.id, secret: connection.secret, pollHoldMs: timers.pollHoldMs },
        corsOrigin,
      );
      return;
    }

    const auth = authenticatePolling(req);
    if (auth === undefined) {
      await readBody(req);
      writeEmpty(res, 403, corsOrigin);
      return;
    }

    if (suffix === '/close') {
      await readBody(req);
      writeEmpty(res, 204, corsOrigin);
      dropConnection(auth.connection.id);
      return;
    }

    if (suffix === '/send') {
      const body = await readBody(req);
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
        for (const message of batch.messages) {
          if (message.kind === controlKind) {
            handleControl(auth.connection.id, new TextDecoder().decode(message.bytes));
          } else if (message.kind === appKind) {
            if (message.bytes.byteLength > limits.messageBytes) {
              writeEmpty(res, 400, corsOrigin);
              dropConnection(auth.connection.id);
              return;
            }
            publish(pubsub, {
              _tag: 'MessageReceived',
              connectionId: auth.connection.id,
              bytes: copyBytes(message.bytes),
            });
          }
        }
      }
      writeJson(res, 200, { ack: auth.state.lastClientSeq }, corsOrigin);
      if (auth.state.held !== undefined && (auth.state.outbound.length > 0 || auth.state.unacked !== undefined)) {
        flushPoll(auth.connection.id, corsOrigin);
      }
      return;
    }

    if (suffix === '/poll') {
      const body = await readBody(req);
      const batch = decodeBatch(body);
      if (batch !== undefined && batch.ack >= (auth.state.unacked?.seq ?? 0) && batch.ack > 0) {
        if (auth.state.unacked !== undefined && batch.ack >= auth.state.unacked.seq) {
          auth.state.unacked = undefined;
          auth.state.lastClientAck = batch.ack;
        }
      }
      if (auth.state.held !== undefined && !auth.state.held.writableEnded) {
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
      void handlePolling(req, res);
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
      publish(pubsub, { _tag: 'ConnectionOpened', connectionId: connection.id });
      sendControl(websocket, { type: 'connected', connectionId: connection.id, secret: connection.secret });
      websocket.on('message', (data, isBinary) => {
        if (!connections.has(connection.id)) {
          return;
        }
        connection.touch();
        if (isBinary) {
          const bytes = rawBytes(data);
          if (bytes.byteLength > limits.messageBytes) {
            websocket.close();
            dropConnection(connection.id);
            return;
          }
          publish(pubsub, { _tag: 'MessageReceived', connectionId: connection.id, bytes });
          return;
        }
        const text = typeof data === 'string' ? data : rawBytes(data);
        handleControl(connection.id, typeof text === 'string' ? text : new TextDecoder().decode(text));
      });
      websocket.on('error', () => {
        websocket.close();
        dropConnection(connection.id);
      });
      websocket.on('close', () => {
        dropConnection(connection.id);
      });
    });
  };

  const detach = (): void => {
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
      Effect.sync(() => {
        if (started) {
          return;
        }
        started = true;
        websocketServer = new WebSocketServer({ noServer: true, maxPayload: limits.messageBytes });
        previousRequestListeners = options.httpServer.listeners('request') as Array<RequestListener>;
        previousUpgradeListeners = options.httpServer.listeners('upgrade') as Array<UpgradeListener>;
        options.httpServer.removeAllListeners('request');
        options.httpServer.removeAllListeners('upgrade');
        options.httpServer.on('request', onRequest);
        options.httpServer.on('upgrade', onUpgrade);
      }),
    stop: () =>
      Effect.sync(() => {
        if (!started) {
          return;
        }
        started = false;
        for (const connectionId of [...connections.keys()]) {
          const connection = connections.get(connectionId);
          dropConnection(connectionId);
          connection?.close();
        }
        websocketServer?.close();
        websocketServer = undefined;
        detach();
      }),
    send: (connectionId, bytes): Effect.Effect<void, UnknownConnectionError | MessageTooLargeError> =>
      Effect.suspend((): Effect.Effect<void, UnknownConnectionError | MessageTooLargeError> => {
        if (bytes.byteLength > limits.messageBytes) {
          return Effect.fail(new MessageTooLargeError({ byteLength: bytes.byteLength, limit: limits.messageBytes }));
        }
        const connection = connections.get(connectionId);
        if (connection === undefined) {
          return Effect.fail(new UnknownConnectionError({ connectionId }));
        }
        connection.sendApp(bytes);
        return Effect.void;
      }),
    broadcast: (roomId, bytes): Effect.Effect<void, MessageTooLargeError> =>
      Effect.suspend((): Effect.Effect<void, MessageTooLargeError> => {
        if (bytes.byteLength > limits.messageBytes) {
          return Effect.fail(new MessageTooLargeError({ byteLength: bytes.byteLength, limit: limits.messageBytes }));
        }
        for (const memberId of rooms.members(roomId)) {
          connections.get(memberId)?.sendApp(bytes);
        }
        return Effect.void;
      }),
  };
}
