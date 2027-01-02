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

export type SignalKind = 'offer' | 'answer' | 'candidate';

export type IceCandidateInit = {
  readonly candidate?: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
  readonly usernameFragment?: string | null;
};

export type SignalControl = {
  readonly type: 'signal';
  readonly to?: string;
  readonly from?: string;
  readonly attempt: number;
  readonly kind: SignalKind;
  readonly sdp?: string;
  readonly candidate?: IceCandidateInit | null;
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
  | PongControl
  | SignalControl;

type ControlFields = {
  readonly type?: unknown;
  readonly connectionId?: unknown;
  readonly secret?: unknown;
  readonly roomId?: unknown;
  readonly connectionIds?: unknown;
  readonly to?: unknown;
  readonly from?: unknown;
  readonly attempt?: unknown;
  readonly kind?: unknown;
  readonly sdp?: unknown;
  readonly candidate?: unknown;
};

function isRecord(value: unknown): value is ControlFields {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isSignalKind(value: unknown): value is SignalKind {
  return value === 'offer' || value === 'answer' || value === 'candidate';
}

type CandidateFields = {
  readonly candidate?: unknown;
  readonly sdpMid?: unknown;
  readonly sdpMLineIndex?: unknown;
  readonly usernameFragment?: unknown;
};

function isCandidateFields(value: unknown): value is CandidateFields {
  return typeof value === 'object' && value !== null;
}

function parseCandidate(value: unknown): IceCandidateInit | null | undefined {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    return undefined;
  }
  if (!isCandidateFields(value)) {
    return undefined;
  }
  const candidate: {
    candidate?: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
    usernameFragment?: string | null;
  } = {};
  if ('candidate' in value) {
    if (typeof value.candidate !== 'string') {
      return undefined;
    }
    candidate.candidate = value.candidate;
  }
  if ('sdpMid' in value) {
    if (value.sdpMid !== null && typeof value.sdpMid !== 'string') {
      return undefined;
    }
    candidate.sdpMid = value.sdpMid;
  }
  if ('sdpMLineIndex' in value) {
    if (value.sdpMLineIndex !== null && typeof value.sdpMLineIndex !== 'number') {
      return undefined;
    }
    candidate.sdpMLineIndex = value.sdpMLineIndex;
  }
  if ('usernameFragment' in value) {
    if (value.usernameFragment !== null && typeof value.usernameFragment !== 'string') {
      return undefined;
    }
    candidate.usernameFragment = value.usernameFragment;
  }
  return candidate;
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
    case 'signal': {
      if (typeof parsed.attempt !== 'number' || !Number.isInteger(parsed.attempt) || parsed.attempt < 1) {
        return undefined;
      }
      if (!isSignalKind(parsed.kind)) {
        return undefined;
      }
      const to = parsed.to === undefined ? undefined : nonEmptyString(parsed.to) ? parsed.to : undefined;
      const from = parsed.from === undefined ? undefined : nonEmptyString(parsed.from) ? parsed.from : undefined;
      if (parsed.to !== undefined && to === undefined) {
        return undefined;
      }
      if (parsed.from !== undefined && from === undefined) {
        return undefined;
      }
      if (parsed.kind === 'offer' || parsed.kind === 'answer') {
        if (!nonEmptyString(parsed.sdp)) {
          return undefined;
        }
        return { type: 'signal', to, from, attempt: parsed.attempt, kind: parsed.kind, sdp: parsed.sdp };
      }
      const candidate = parseCandidate(parsed.candidate);
      if (candidate === undefined && parsed.candidate !== undefined) {
        return undefined;
      }
      return { type: 'signal', to, from, attempt: parsed.attempt, kind: 'candidate', candidate: candidate ?? null };
    }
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
