import { Effect } from 'effect';

export type NetworkingServer = {
  start: () => Effect.Effect<void>;
  stop: () => Effect.Effect<void>;
};

export function createNetworkingServer(): NetworkingServer {
  return {
    start: () => Effect.void,
    stop: () => Effect.void,
  };
}
