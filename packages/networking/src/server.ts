import { randomUUID } from 'node:crypto';
import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { Effect, PubSub, Schema, Stream } from 'effect';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';
import { defaultCheckOrigin, headerValue } from './server/origin';
import { createRoomRegistry } from './server/rooms';
import { copyBytes, encodeControl, parseControl } from './shared/control';
import { isUnderPath, normalizePath } from './shared/path';

export class UnknownConnectionError extends Schema.TaggedError<UnknownConnectionError>()('UnknownConnectionError', {
  connectionId: Schema.String,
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

export type NetworkingServerOptions = {
  readonly httpServer: HttpServer;
  readonly path?: string;
  readonly authorizeJoin: AuthorizeJoin;
  readonly checkOrigin?: CheckOrigin;
};

export type NetworkingServer = {
  readonly events: Stream.Stream<NetworkingServerEvent>;
  start: () => Effect.Effect<void>;
  stop: () => Effect.Effect<void>;
  send: (connectionId: string, bytes: Uint8Array) => Effect.Effect<void, UnknownConnectionError>;
  broadcast: (roomId: string, bytes: Uint8Array) => Effect.Effect<void>;
};

type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;
type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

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

export function createNetworkingServer(options: NetworkingServerOptions): NetworkingServer {
  if (typeof options.authorizeJoin !== 'function') {
    throw new TypeError('authorizeJoin is required');
  }
  const path = normalizePath(options.path);
  const checkOrigin = options.checkOrigin ?? defaultCheckOrigin;
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingServerEvent>());
  const connections = new Map<string, WebSocket>();
  const rooms = createRoomRegistry();

  let started = false;
  let previousRequestListeners: Array<RequestListener> = [];
  let previousUpgradeListeners: Array<UpgradeListener> = [];
  let websocketServer: WebSocketServer | undefined;

  const notifyRoom = (
    roomId: string,
    except: string | undefined,
    message: Parameters<typeof encodeControl>[0],
  ): void => {
    for (const memberId of rooms.members(roomId)) {
      if (memberId === except) {
        continue;
      }
      const websocket = connections.get(memberId);
      if (websocket !== undefined) {
        sendControl(websocket, message);
      }
    }
  };

  const dropConnection = (connectionId: string): void => {
    if (!connections.has(connectionId)) {
      return;
    }
    const left = rooms.leaveAll(connectionId);
    connections.delete(connectionId);
    for (const room of left) {
      notifyRoom(room.roomId, undefined, { type: 'memberLeft', roomId: room.roomId, connectionId });
    }
    publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
  };

  const handleControl = (connectionId: string, websocket: WebSocket, text: string): void => {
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
        sendControl(websocket, { type: 'joinRefused', roomId: message.roomId });
        return;
      }
      const members = rooms.join(connectionId, message.roomId);
      sendControl(websocket, { type: 'roster', roomId: message.roomId, connectionIds: members });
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
    }
  };

  const onRequest: RequestListener = (req, res) => {
    if (isUnderPath(req.url, path)) {
      res.writeHead(404);
      res.end();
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
      const connectionId = randomUUID();
      connections.set(connectionId, websocket);
      publish(pubsub, { _tag: 'ConnectionOpened', connectionId });
      sendControl(websocket, { type: 'connected', connectionId });
      websocket.on('message', (data, isBinary) => {
        if (!connections.has(connectionId)) {
          return;
        }
        if (isBinary) {
          publish(pubsub, { _tag: 'MessageReceived', connectionId, bytes: rawBytes(data) });
          return;
        }
        const text = typeof data === 'string' ? data : rawBytes(data);
        handleControl(connectionId, websocket, typeof text === 'string' ? text : new TextDecoder().decode(text));
      });
      websocket.on('close', () => {
        dropConnection(connectionId);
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
        websocketServer = new WebSocketServer({ noServer: true });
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
          const websocket = connections.get(connectionId);
          dropConnection(connectionId);
          websocket?.close();
        }
        websocketServer?.close();
        websocketServer = undefined;
        detach();
      }),
    send: (connectionId, bytes) =>
      Effect.suspend(() => {
        const websocket = connections.get(connectionId);
        if (websocket === undefined) {
          return Effect.fail(new UnknownConnectionError({ connectionId }));
        }
        sendBytes(websocket, bytes);
        return Effect.void;
      }),
    broadcast: (roomId, bytes) =>
      Effect.sync(() => {
        for (const memberId of rooms.members(roomId)) {
          const websocket = connections.get(memberId);
          if (websocket !== undefined) {
            sendBytes(websocket, bytes);
          }
        }
      }),
  };
}
