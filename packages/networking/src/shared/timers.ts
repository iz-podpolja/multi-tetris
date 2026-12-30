export type NetworkingTimers = {
  readonly pingIntervalMs?: number;
  readonly disconnectLimitMs?: number;
  readonly pollHoldMs?: number;
  readonly websocketWaitMs?: number;
  readonly reconnectInitialMaxMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly reconnectStableMs?: number;
};

export type ResolvedNetworkingTimers = {
  readonly pingIntervalMs: number;
  readonly disconnectLimitMs: number;
  readonly pollHoldMs: number;
  readonly websocketWaitMs: number;
  readonly reconnectInitialMaxMs: number;
  readonly reconnectMaxDelayMs: number;
  readonly reconnectStableMs: number;
};

export const defaultTimers: ResolvedNetworkingTimers = {
  pingIntervalMs: 5_000,
  disconnectLimitMs: 15_000,
  pollHoldMs: 20_000,
  websocketWaitMs: 5_000,
  reconnectInitialMaxMs: 500,
  reconnectMaxDelayMs: 15_000,
  reconnectStableMs: 15_000,
};

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveTimers(timers: NetworkingTimers | undefined): ResolvedNetworkingTimers {
  return {
    pingIntervalMs: positiveMs(timers?.pingIntervalMs, defaultTimers.pingIntervalMs),
    disconnectLimitMs: positiveMs(timers?.disconnectLimitMs, defaultTimers.disconnectLimitMs),
    pollHoldMs: positiveMs(timers?.pollHoldMs, defaultTimers.pollHoldMs),
    websocketWaitMs: positiveMs(timers?.websocketWaitMs, defaultTimers.websocketWaitMs),
    reconnectInitialMaxMs: positiveMs(timers?.reconnectInitialMaxMs, defaultTimers.reconnectInitialMaxMs),
    reconnectMaxDelayMs: positiveMs(timers?.reconnectMaxDelayMs, defaultTimers.reconnectMaxDelayMs),
    reconnectStableMs: positiveMs(timers?.reconnectStableMs, defaultTimers.reconnectStableMs),
  };
}
