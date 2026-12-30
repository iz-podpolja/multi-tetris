export type NetworkingLimits = {
  readonly messageBytes?: number;
  readonly queueBytes?: number;
};

export type ResolvedNetworkingLimits = {
  readonly messageBytes: number;
  readonly queueBytes: number;
};

export const defaultLimits: ResolvedNetworkingLimits = {
  messageBytes: 64 * 1024,
  queueBytes: 1024 * 1024,
};

function positiveBytes(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveLimits(limits: NetworkingLimits | undefined): ResolvedNetworkingLimits {
  return {
    messageBytes: positiveBytes(limits?.messageBytes, defaultLimits.messageBytes),
    queueBytes: positiveBytes(limits?.queueBytes, defaultLimits.queueBytes),
  };
}
