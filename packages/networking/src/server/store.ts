import { Effect } from 'effect';
import { AdapterError } from './adapter-error';

export type StoreConnection = {
  readonly connectionId: string;
  readonly processId: string;
};

export type LeftRoom = {
  readonly roomId: string;
  readonly remaining: ReadonlyArray<string>;
};

export type NetworkingStore = {
  readonly addConnection: (connection: StoreConnection) => Effect.Effect<void, AdapterError>;
  readonly removeConnection: (connectionId: string) => Effect.Effect<void, AdapterError>;
  readonly processOf: (connectionId: string) => Effect.Effect<string | undefined, AdapterError>;
  readonly connectionsOf: (processId: string) => Effect.Effect<ReadonlyArray<string>, AdapterError>;
  readonly joinRoom: (connectionId: string, roomId: string) => Effect.Effect<ReadonlyArray<string>, AdapterError>;
  readonly leaveRoom: (connectionId: string, roomId: string) => Effect.Effect<boolean, AdapterError>;
  readonly leaveAllRooms: (connectionId: string) => Effect.Effect<ReadonlyArray<LeftRoom>, AdapterError>;
  readonly members: (roomId: string) => Effect.Effect<ReadonlyArray<string>, AdapterError>;
  readonly roomsOf: (connectionId: string) => Effect.Effect<ReadonlyArray<string>, AdapterError>;
  readonly renewLease: (processId: string, expireAfterMs: number) => Effect.Effect<void, AdapterError>;
  readonly expiredProcesses: () => Effect.Effect<ReadonlyArray<string>, AdapterError>;
  readonly releaseLease: (processId: string) => Effect.Effect<void, AdapterError>;
};

type Lease = {
  readonly expiresAt: number;
};

function storeError(reason: string): AdapterError {
  return new AdapterError({ adapter: 'store', reason });
}

export function createMemoryStore(): NetworkingStore {
  const processes = new Map<string, string>();
  const rooms = new Map<string, Set<string>>();
  const membership = new Map<string, Set<string>>();
  const leases = new Map<string, Lease>();

  const membersOf = (roomId: string): Set<string> => {
    const existing = rooms.get(roomId);
    if (existing !== undefined) {
      return existing;
    }
    const created = new Set<string>();
    rooms.set(roomId, created);
    return created;
  };

  const roomsFor = (connectionId: string): Set<string> => {
    const existing = membership.get(connectionId);
    if (existing !== undefined) {
      return existing;
    }
    const created = new Set<string>();
    membership.set(connectionId, created);
    return created;
  };

  const members = (roomId: string): ReadonlyArray<string> => [...(rooms.get(roomId) ?? [])];

  const leaveRoom = (connectionId: string, roomId: string): boolean => {
    const roomMembers = rooms.get(roomId);
    const joined = membership.get(connectionId);
    if (roomMembers === undefined || joined === undefined || !joined.has(roomId)) {
      return false;
    }
    roomMembers.delete(connectionId);
    joined.delete(roomId);
    if (roomMembers.size === 0) {
      rooms.delete(roomId);
    }
    if (joined.size === 0) {
      membership.delete(connectionId);
    }
    return true;
  };

  return {
    addConnection: (connection) =>
      Effect.sync(() => {
        processes.set(connection.connectionId, connection.processId);
      }),
    removeConnection: (connectionId) =>
      Effect.sync(() => {
        processes.delete(connectionId);
        const joined = membership.get(connectionId);
        if (joined === undefined) {
          return;
        }
        for (const roomId of [...joined]) {
          leaveRoom(connectionId, roomId);
        }
      }),
    processOf: (connectionId) => Effect.sync(() => processes.get(connectionId)),
    connectionsOf: (processId) =>
      Effect.sync(() => {
        const ids: Array<string> = [];
        for (const [connectionId, owner] of processes) {
          if (owner === processId) {
            ids.push(connectionId);
          }
        }
        return ids;
      }),
    joinRoom: (connectionId, roomId) =>
      Effect.suspend(() => {
        if (!processes.has(connectionId)) {
          return Effect.fail(storeError('unknown connection'));
        }
        membersOf(roomId).add(connectionId);
        roomsFor(connectionId).add(roomId);
        return Effect.succeed([...membersOf(roomId)]);
      }),
    leaveRoom: (connectionId, roomId) => Effect.sync(() => leaveRoom(connectionId, roomId)),
    leaveAllRooms: (connectionId) =>
      Effect.sync(() => {
        const joined = membership.get(connectionId);
        if (joined === undefined) {
          return [];
        }
        const left: Array<LeftRoom> = [];
        for (const roomId of [...joined]) {
          leaveRoom(connectionId, roomId);
          left.push({ roomId, remaining: members(roomId) });
        }
        return left;
      }),
    members: (roomId) => Effect.sync(() => members(roomId)),
    roomsOf: (connectionId) => Effect.sync(() => [...(membership.get(connectionId) ?? [])]),
    renewLease: (processId, expireAfterMs) =>
      Effect.sync(() => {
        leases.set(processId, { expiresAt: Date.now() + expireAfterMs });
      }),
    expiredProcesses: () =>
      Effect.sync(() => {
        const now = Date.now();
        const expired: Array<string> = [];
        for (const [processId, lease] of leases) {
          if (lease.expiresAt <= now) {
            expired.push(processId);
          }
        }
        return expired;
      }),
    releaseLease: (processId) =>
      Effect.sync(() => {
        leases.delete(processId);
      }),
  };
}
