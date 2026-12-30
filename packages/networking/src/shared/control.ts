export type ConnectedControl = {
  readonly type: 'connected';
  readonly connectionId: string;
  readonly secret: string;
};

export type JoinControl = {
  readonly type: 'join';
  readonly roomId: string;
};

export type LeaveControl = {
  readonly type: 'leave';
  readonly roomId: string;
};

export type RosterControl = {
  readonly type: 'roster';
  readonly roomId: string;
  readonly connectionIds: ReadonlyArray<string>;
};

export type MemberJoinedControl = {
  readonly type: 'memberJoined';
  readonly roomId: string;
  readonly connectionId: string;
};

export type MemberLeftControl = {
  readonly type: 'memberLeft';
  readonly roomId: string;
  readonly connectionId: string;
};

export type JoinRefusedControl = {
  readonly type: 'joinRefused';
  readonly roomId: string;
};

export type DropPreviousControl = {
  readonly type: 'dropPrevious';
  readonly connectionId: string;
  readonly secret: string;
};

export type PingControl = {
  readonly type: 'ping';
};

export type PongControl = {
  readonly type: 'pong';
};

export type ControlMessage =
  | ConnectedControl
  | JoinControl
  | LeaveControl
  | RosterControl
  | MemberJoinedControl
  | MemberLeftControl
  | JoinRefusedControl
  | DropPreviousControl
  | PingControl
  | PongControl;

type ControlFields = {
  readonly type?: unknown;
  readonly connectionId?: unknown;
  readonly secret?: unknown;
  readonly roomId?: unknown;
  readonly connectionIds?: unknown;
};

function isRecord(value: unknown): value is ControlFields {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function stringIds(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const ids: Array<string> = [];
  for (const item of value) {
    if (!nonEmptyString(item)) {
      return undefined;
    }
    ids.push(item);
  }
  return ids;
}

export function parseControl(text: string): ControlMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return undefined;
  }
  switch (parsed.type) {
    case 'connected':
      return nonEmptyString(parsed.connectionId) && nonEmptyString(parsed.secret)
        ? { type: 'connected', connectionId: parsed.connectionId, secret: parsed.secret }
        : undefined;
    case 'join':
      return nonEmptyString(parsed.roomId) ? { type: 'join', roomId: parsed.roomId } : undefined;
    case 'leave':
      return nonEmptyString(parsed.roomId) ? { type: 'leave', roomId: parsed.roomId } : undefined;
    case 'roster': {
      const connectionIds = stringIds(parsed.connectionIds);
      return nonEmptyString(parsed.roomId) && connectionIds !== undefined
        ? { type: 'roster', roomId: parsed.roomId, connectionIds }
        : undefined;
    }
    case 'memberJoined':
      return nonEmptyString(parsed.roomId) && nonEmptyString(parsed.connectionId)
        ? { type: 'memberJoined', roomId: parsed.roomId, connectionId: parsed.connectionId }
        : undefined;
    case 'memberLeft':
      return nonEmptyString(parsed.roomId) && nonEmptyString(parsed.connectionId)
        ? { type: 'memberLeft', roomId: parsed.roomId, connectionId: parsed.connectionId }
        : undefined;
    case 'joinRefused':
      return nonEmptyString(parsed.roomId) ? { type: 'joinRefused', roomId: parsed.roomId } : undefined;
    case 'dropPrevious':
      return nonEmptyString(parsed.connectionId) && nonEmptyString(parsed.secret)
        ? { type: 'dropPrevious', connectionId: parsed.connectionId, secret: parsed.secret }
        : undefined;
    case 'ping':
      return { type: 'ping' };
    case 'pong':
      return { type: 'pong' };
    default:
      return undefined;
  }
}

export function encodeControl(message: ControlMessage): string {
  return JSON.stringify(message);
}

export function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
