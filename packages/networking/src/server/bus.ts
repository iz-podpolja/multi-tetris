import { Effect } from 'effect';
import type { IceCandidateInit, SignalKind } from '../shared/control';
import { copyBytes } from '../shared/control';
import type { AdapterError } from './adapter-error';

export type BusUnicast = {
  readonly _tag: 'Unicast';
  readonly connectionId: string;
  readonly bytes: Uint8Array;
};

export type BusBroadcast = {
  readonly _tag: 'Broadcast';
  readonly roomId: string;
  readonly connectionIds: ReadonlyArray<string>;
  readonly bytes: Uint8Array;
};

export type BusSignal = {
  readonly _tag: 'Signal';
  readonly connectionId: string;
  readonly from: string;
  readonly attempt: number;
  readonly kind: SignalKind;
  readonly sdp?: string;
  readonly candidate?: IceCandidateInit | null;
};

export type BusMemberJoined = {
  readonly _tag: 'MemberJoined';
  readonly connectionId: string;
  readonly roomId: string;
  readonly memberId: string;
};

export type BusMemberLeft = {
  readonly _tag: 'MemberLeft';
  readonly connectionId: string;
  readonly roomId: string;
  readonly memberId: string;
};

export type BusDrop = {
  readonly _tag: 'Drop';
  readonly connectionId: string;
  readonly secret: string;
};

export type NetworkingBusPayload = BusUnicast | BusBroadcast | BusSignal | BusMemberJoined | BusMemberLeft | BusDrop;

export type NetworkingBusMessage = {
  readonly processId: string;
  readonly payload: NetworkingBusPayload;
};

export type NetworkingBus = {
  readonly publish: (message: NetworkingBusMessage) => Effect.Effect<void, AdapterError>;
  readonly subscribe: (
    processId: string,
    receive: (payload: NetworkingBusPayload) => void,
  ) => Effect.Effect<() => void, AdapterError>;
};

function copyPayload(payload: NetworkingBusPayload): NetworkingBusPayload {
  if (payload._tag === 'Unicast' || payload._tag === 'Broadcast') {
    return { ...payload, bytes: copyBytes(payload.bytes) };
  }
  return payload;
}

export function createMemoryBus(): NetworkingBus {
  const subscribers = new Map<string, Set<(payload: NetworkingBusPayload) => void>>();
  const queues = new Map<string, Array<NetworkingBusPayload>>();
  const delivering = new Set<string>();

  const deliver = (processId: string): void => {
    if (delivering.has(processId)) {
      return;
    }
    delivering.add(processId);
    try {
      const queue = queues.get(processId);
      const handlers = subscribers.get(processId);
      while (queue !== undefined && queue.length > 0) {
        const payload = queue.shift();
        if (payload === undefined) {
          break;
        }
        if (handlers === undefined) {
          continue;
        }
        for (const handler of handlers) {
          handler(payload);
        }
      }
    } finally {
      delivering.delete(processId);
    }
  };

  return {
    publish: (message) =>
      Effect.sync(() => {
        const queue = queues.get(message.processId) ?? [];
        queue.push(copyPayload(message.payload));
        queues.set(message.processId, queue);
        deliver(message.processId);
      }),
    subscribe: (processId, receive) =>
      Effect.sync(() => {
        const handlers = subscribers.get(processId) ?? new Set<(payload: NetworkingBusPayload) => void>();
        handlers.add(receive);
        subscribers.set(processId, handlers);
        deliver(processId);
        return () => {
          handlers.delete(receive);
          if (handlers.size === 0) {
            subscribers.delete(processId);
          }
        };
      }),
  };
}
