export type ClientNetworkingLimits = {
  readonly messageBytes?: number;
  readonly queueBytes?: number;
  readonly p2pMessageBytes?: number;
  readonly peerQueueBytes?: number;
};

export type ServerNetworkingLimits = {
  readonly messageBytes?: number;
  readonly queueBytes?: number;
};

export type NetworkingLimits = ClientNetworkingLimits;

export type ResolvedNetworkingLimits = {
  readonly messageBytes: number;
  readonly queueBytes: number;
};

export const defaultLimits: ResolvedNetworkingLimits = {
  messageBytes: 64 * 1024,
  queueBytes: 1024 * 1024,
};

export const defaultP2pMessageBytes = 16 * 1024;
export const defaultPeerQueueBytes = 64 * 1024;

function positiveBytes(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveLimits(limits: NetworkingLimits | undefined): ResolvedNetworkingLimits {
  return {
    messageBytes: positiveBytes(limits?.messageBytes, defaultLimits.messageBytes),
    queueBytes: positiveBytes(limits?.queueBytes, defaultLimits.queueBytes),
  };
}

export function resolveP2pMessageBytes(limits: ClientNetworkingLimits | undefined): number {
  return positiveBytes(limits?.p2pMessageBytes, defaultP2pMessageBytes);
}

export function resolvePeerQueueBytes(limits: ClientNetworkingLimits | undefined): number {
  return positiveBytes(limits?.peerQueueBytes, defaultPeerQueueBytes);
}
