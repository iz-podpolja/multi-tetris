import { randomUUID } from 'node:crypto';
import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { Effect, PubSub, Stream } from 'effect';
import { type WebSocket, WebSocketServer } from 'ws';
import { defaultCheckOrigin, headerValue } from './server/origin';
import { isUnderPath, normalizePath } from './shared/path';

export type CheckOrigin = (origin: string | undefined, host: string | undefined) => boolean;

export type ConnectionOpened = {
  readonly _tag: 'ConnectionOpened';
  readonly connectionId: string;
};

export type ConnectionClosed = {
  readonly _tag: 'ConnectionClosed';
  readonly connectionId: string;
};

export type NetworkingServerEvent = ConnectionOpened | ConnectionClosed;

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

export function createNetworkingServer(options: NetworkingServerOptions): NetworkingServer {
  const path = normalizePath(options.path);
  const checkOrigin = options.checkOrigin ?? defaultCheckOrigin;
  const pubsub = Effect.runSync(PubSub.unbounded<NetworkingServerEvent>());
  const connections = new Map<string, WebSocket>();

  let started = false;
  let previousRequestListeners: Array<RequestListener> = [];
  let previousUpgradeListeners: Array<UpgradeListener> = [];
  let websocketServer: WebSocketServer | undefined;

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
      websocket.send(JSON.stringify({ type: 'connected', connectionId }));
      websocket.on('close', () => {
        if (!connections.has(connectionId)) {
          return;
        }
        connections.delete(connectionId);
        publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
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
        for (const [connectionId, websocket] of connections) {
          connections.delete(connectionId);
          websocket.close();
          publish(pubsub, { _tag: 'ConnectionClosed', connectionId });
        }
        websocketServer?.close();
        websocketServer = undefined;
        detach();
      }),
  };
}
