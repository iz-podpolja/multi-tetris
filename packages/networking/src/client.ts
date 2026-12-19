import { Effect } from 'effect';

export type NetworkingClient = {
  connect: () => Effect.Effect<void>;
  close: () => Effect.Effect<void>;
};

export function createNetworkingClient(): NetworkingClient {
  return {
    connect: () => Effect.void,
    close: () => Effect.void,
  };
}
