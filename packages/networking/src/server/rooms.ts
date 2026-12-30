export type RoomRegistry = {
  join: (connectionId: string, roomId: string) => ReadonlyArray<string>;
  leave: (connectionId: string, roomId: string) => boolean;
  leaveAll: (
    connectionId: string,
  ) => ReadonlyArray<{ readonly roomId: string; readonly remaining: ReadonlyArray<string> }>;
  members: (roomId: string) => ReadonlyArray<string>;
  roomsOf: (connectionId: string) => ReadonlyArray<string>;
};

export function createRoomRegistry(): RoomRegistry {
  const rooms = new Map<string, Set<string>>();
  const membership = new Map<string, Set<string>>();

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

  const leave = (connectionId: string, roomId: string): boolean => {
    const members = rooms.get(roomId);
    const joined = membership.get(connectionId);
    if (members === undefined || joined === undefined || !joined.has(roomId)) {
      return false;
    }
    members.delete(connectionId);
    joined.delete(roomId);
    if (members.size === 0) {
      rooms.delete(roomId);
    }
    if (joined.size === 0) {
      membership.delete(connectionId);
    }
    return true;
  };

  const members = (roomId: string): ReadonlyArray<string> => [...(rooms.get(roomId) ?? [])];

  return {
    join(connectionId, roomId) {
      membersOf(roomId).add(connectionId);
      roomsFor(connectionId).add(roomId);
      return [...membersOf(roomId)];
    },
    leave,
    leaveAll(connectionId) {
      const joined = membership.get(connectionId);
      if (joined === undefined) {
        return [];
      }
      const left: Array<{ readonly roomId: string; readonly remaining: ReadonlyArray<string> }> = [];
      for (const roomId of [...joined]) {
        leave(connectionId, roomId);
        left.push({ roomId, remaining: members(roomId) });
      }
      return left;
    },
    members,
    roomsOf(connectionId) {
      return [...(membership.get(connectionId) ?? [])];
    },
  };
}
