import { copyBytes, type IceCandidateInit, type SignalControl } from '../shared/control';
import { defaultP2pMessageBytes, defaultPeerQueueBytes } from '../shared/limits';

export type MeshSignal = {
  readonly attempt: number;
  readonly kind: SignalControl['kind'];
  readonly sdp?: string;
  readonly candidate?: IceCandidateInit | null;
};

export type MeshOptions = {
  readonly iceServers: ReadonlyArray<RTCIceServer>;
  readonly p2pMessageBytes: number;
  readonly peerQueueBytes: number;
  sendSignal: (to: string, signal: MeshSignal) => void;
  onPeerOpened: (peerId: string) => void;
  onPeerLost: (peerId: string) => void;
  onPeerMessage: (peerId: string, bytes: Uint8Array) => void;
};

export type MeshSendResult = 'ok' | 'unavailable' | 'too-large' | 'dropped';

type PeerLink = {
  readonly peerId: string;
  attempt: number;
  peerConnection: RTCPeerConnection | undefined;
  channel: RTCDataChannel | undefined;
  opened: boolean;
  pendingCandidates: Array<IceCandidateInit | null>;
  retryCount: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  signalChain: Promise<void>;
};

const retryDelaysMs = [1_000, 2_000, 4_000] as const;

export const defaultIceServers: ReadonlyArray<RTCIceServer> = [{ urls: 'stun:stun.cloudflare.com' }];
export { defaultP2pMessageBytes, defaultPeerQueueBytes };

function channelOpen(channel: RTCDataChannel | undefined): channel is RTCDataChannel {
  return channel !== undefined && channel.readyState === 'open';
}

export function createMesh(options: MeshOptions) {
  const peers = new Map<string, PeerLink>();
  let localId: string | undefined;
  let closed = false;

  const shouldOffer = (peerId: string): boolean => localId !== undefined && localId < peerId;

  const clearRetry = (link: PeerLink): void => {
    if (link.retryTimer !== undefined) {
      clearTimeout(link.retryTimer);
      link.retryTimer = undefined;
    }
  };

  const closePeerConnection = (link: PeerLink): void => {
    const channel = link.channel;
    const peerConnection = link.peerConnection;
    link.channel = undefined;
    link.peerConnection = undefined;
    link.pendingCandidates = [];
    if (channel !== undefined) {
      channel.onopen = null;
      channel.onclose = null;
      channel.onerror = null;
      channel.onmessage = null;
      try {
        channel.close();
      } catch {
        // already closed
      }
    }
    if (peerConnection !== undefined) {
      peerConnection.onicecandidate = null;
      peerConnection.ondatachannel = null;
      peerConnection.onconnectionstatechange = null;
      peerConnection.oniceconnectionstatechange = null;
      try {
        peerConnection.close();
      } catch {
        // already closed
      }
    }
  };

  const markLost = (link: PeerLink): void => {
    if (!link.opened) {
      return;
    }
    link.opened = false;
    options.onPeerLost(link.peerId);
  };

  const attachChannel = (link: PeerLink, channel: RTCDataChannel): void => {
    link.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      if (closed || peers.get(link.peerId) !== link || link.channel !== channel) {
        return;
      }
      if (!link.opened) {
        link.opened = true;
        link.retryCount = 0;
        clearRetry(link);
        options.onPeerOpened(link.peerId);
      }
    };
    channel.onclose = () => {
      if (closed || peers.get(link.peerId) !== link || link.channel !== channel) {
        return;
      }
      failLink(link);
    };
    channel.onerror = () => {
      if (closed || peers.get(link.peerId) !== link || link.channel !== channel) {
        return;
      }
      failLink(link);
    };
    channel.onmessage = (event) => {
      if (closed || peers.get(link.peerId) !== link) {
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        options.onPeerMessage(link.peerId, copyBytes(new Uint8Array(event.data)));
        return;
      }
      if (event.data instanceof Uint8Array) {
        options.onPeerMessage(link.peerId, copyBytes(event.data));
      }
    };
    if (channel.readyState === 'open' && !link.opened) {
      link.opened = true;
      link.retryCount = 0;
      clearRetry(link);
      options.onPeerOpened(link.peerId);
    }
  };

  const failLink = (link: PeerLink): void => {
    if (closed || peers.get(link.peerId) !== link) {
      return;
    }
    markLost(link);
    closePeerConnection(link);
    scheduleRetry(link);
  };

  const scheduleRetry = (link: PeerLink): void => {
    if (closed || peers.get(link.peerId) !== link || link.retryTimer !== undefined) {
      return;
    }
    if (!shouldOffer(link.peerId)) {
      return;
    }
    if (link.retryCount >= retryDelaysMs.length) {
      return;
    }
    const delay = retryDelaysMs[link.retryCount] ?? 4_000;
    link.retryCount += 1;
    link.retryTimer = setTimeout(() => {
      link.retryTimer = undefined;
      if (closed || peers.get(link.peerId) !== link) {
        return;
      }
      startAttempt(link);
    }, delay);
  };

  const flushCandidates = async (link: PeerLink): Promise<void> => {
    const peerConnection = link.peerConnection;
    if (peerConnection === undefined || peerConnection.remoteDescription === null) {
      return;
    }
    const pending = link.pendingCandidates.splice(0);
    for (const candidate of pending) {
      try {
        await peerConnection.addIceCandidate(candidate);
      } catch {
        // late or invalid candidates are ignored
      }
    }
  };

  const createPeerConnection = (link: PeerLink): RTCPeerConnection => {
    const peerConnection = new RTCPeerConnection({ iceServers: [...options.iceServers] });
    link.peerConnection = peerConnection;
    peerConnection.onicecandidate = (event) => {
      if (closed || peers.get(link.peerId) !== link || link.peerConnection !== peerConnection) {
        return;
      }
      options.sendSignal(link.peerId, {
        attempt: link.attempt,
        kind: 'candidate',
        candidate: event.candidate === null ? null : event.candidate.toJSON(),
      });
    };
    peerConnection.ondatachannel = (event) => {
      if (closed || peers.get(link.peerId) !== link || link.peerConnection !== peerConnection) {
        return;
      }
      attachChannel(link, event.channel);
    };
    peerConnection.onconnectionstatechange = () => {
      if (closed || peers.get(link.peerId) !== link || link.peerConnection !== peerConnection) {
        return;
      }
      if (peerConnection.connectionState === 'failed' || peerConnection.connectionState === 'closed') {
        failLink(link);
      }
    };
    return peerConnection;
  };

  const startAttempt = (link: PeerLink): void => {
    if (closed || localId === undefined) {
      return;
    }
    if (channelOpen(link.channel)) {
      return;
    }
    closePeerConnection(link);
    if (!shouldOffer(link.peerId)) {
      createPeerConnection(link);
      return;
    }
    link.attempt += 1;
    const peerConnection = createPeerConnection(link);
    const channel = peerConnection.createDataChannel('p2p', { ordered: false, maxRetransmits: 0 });
    attachChannel(link, channel);
    void (async () => {
      try {
        const offer = await peerConnection.createOffer();
        if (closed || peers.get(link.peerId) !== link || link.peerConnection !== peerConnection) {
          return;
        }
        await peerConnection.setLocalDescription(offer);
        if (
          closed ||
          peers.get(link.peerId) !== link ||
          link.peerConnection !== peerConnection ||
          peerConnection.localDescription === null
        ) {
          return;
        }
        options.sendSignal(link.peerId, {
          attempt: link.attempt,
          kind: 'offer',
          sdp: peerConnection.localDescription.sdp,
        });
      } catch {
        failLink(link);
      }
    })();
  };

  const ensurePeer = (peerId: string): PeerLink => {
    const existing = peers.get(peerId);
    if (existing !== undefined) {
      return existing;
    }
    const link: PeerLink = {
      peerId,
      attempt: 0,
      peerConnection: undefined,
      channel: undefined,
      opened: false,
      pendingCandidates: [],
      retryCount: 0,
      retryTimer: undefined,
      signalChain: Promise.resolve(),
    };
    peers.set(peerId, link);
    startAttempt(link);
    return link;
  };

  const handleSignal = async (from: string, signal: MeshSignal): Promise<void> => {
    if (closed || localId === undefined || from === localId) {
      return;
    }
    const link = peers.get(from) ?? ensurePeer(from);
    if (signal.attempt < link.attempt) {
      return;
    }
    if (signal.attempt > link.attempt) {
      closePeerConnection(link);
      link.attempt = signal.attempt;
      createPeerConnection(link);
    }
    if (link.peerConnection === undefined) {
      createPeerConnection(link);
    }
    const peerConnection = link.peerConnection;
    if (peerConnection === undefined) {
      return;
    }
    try {
      if (signal.kind === 'offer' && signal.sdp !== undefined) {
        if (shouldOffer(from)) {
          return;
        }
        await peerConnection.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
        await flushCandidates(link);
        const answer = await peerConnection.createAnswer();
        if (closed || peers.get(from) !== link || link.peerConnection !== peerConnection) {
          return;
        }
        await peerConnection.setLocalDescription(answer);
        if (peerConnection.localDescription === null) {
          return;
        }
        options.sendSignal(from, {
          attempt: link.attempt,
          kind: 'answer',
          sdp: peerConnection.localDescription.sdp,
        });
        return;
      }
      if (signal.kind === 'answer' && signal.sdp !== undefined) {
        if (!shouldOffer(from) || peerConnection.signalingState !== 'have-local-offer') {
          return;
        }
        await peerConnection.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
        await flushCandidates(link);
        return;
      }
      if (signal.kind === 'candidate') {
        if (peerConnection.remoteDescription === null) {
          link.pendingCandidates.push(signal.candidate ?? null);
          return;
        }
        await peerConnection.addIceCandidate(signal.candidate ?? null);
      }
    } catch {
      failLink(link);
    }
  };

  return {
    setLocalId(id: string | undefined) {
      localId = id;
    },
    syncPeers(peerIds: ReadonlyArray<string>) {
      if (closed) {
        return;
      }
      const wanted = new Set(peerIds.filter((id) => id !== localId));
      for (const peerId of wanted) {
        ensurePeer(peerId);
      }
      for (const [peerId, link] of [...peers.entries()]) {
        if (wanted.has(peerId)) {
          continue;
        }
        clearRetry(link);
        markLost(link);
        closePeerConnection(link);
        peers.delete(peerId);
      }
    },
    handleSignal(from: string, signal: MeshSignal) {
      if (closed || localId === undefined || from === localId) {
        return;
      }
      const link = peers.get(from) ?? ensurePeer(from);
      link.signalChain = link.signalChain.then(
        () => handleSignal(from, signal),
        () => handleSignal(from, signal),
      );
    },
    send(peerId: string, bytes: Uint8Array): MeshSendResult {
      if (bytes.byteLength > options.p2pMessageBytes) {
        return 'too-large';
      }
      const link = peers.get(peerId);
      if (link === undefined || !channelOpen(link.channel)) {
        return 'unavailable';
      }
      if (link.channel.bufferedAmount + bytes.byteLength > options.peerQueueBytes) {
        return 'dropped';
      }
      link.channel.send(copyBytes(bytes));
      return 'ok';
    },
    closeAll() {
      closed = true;
      for (const link of peers.values()) {
        clearRetry(link);
        markLost(link);
        closePeerConnection(link);
      }
      peers.clear();
    },
    reset() {
      for (const link of peers.values()) {
        clearRetry(link);
        markLost(link);
        closePeerConnection(link);
      }
      peers.clear();
      closed = false;
    },
  };
}

export type Mesh = ReturnType<typeof createMesh>;
