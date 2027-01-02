export const controlKind = 1;
export const appKind = 2;

export type BatchMessage = {
  readonly kind: typeof controlKind | typeof appKind;
  readonly bytes: Uint8Array;
};

export type PollingBatch = {
  readonly seq: number;
  readonly ack: number;
  readonly messages: ReadonlyArray<BatchMessage>;
};

const headerLength = 10;
const messageHeaderLength = 5;

export function batchSize(messages: ReadonlyArray<BatchMessage>): number {
  let size = headerLength;
  for (const message of messages) {
    size += messageHeaderLength + message.bytes.byteLength;
  }
  return size;
}

function writeUint32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value);
}

function writeUint16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value);
}

export function encodeBatch(batch: PollingBatch): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(batchSize(batch.messages));
  const view = new DataView(bytes.buffer);
  writeUint32(view, 0, batch.seq);
  writeUint32(view, 4, batch.ack);
  writeUint16(view, 8, batch.messages.length);
  let offset = headerLength;
  for (const message of batch.messages) {
    bytes[offset] = message.kind;
    view.setUint32(offset + 1, message.bytes.byteLength);
    bytes.set(message.bytes, offset + 5);
    offset += 5 + message.bytes.byteLength;
  }
  return bytes;
}

export function decodeBatch(bytes: Uint8Array): PollingBatch | undefined {
  if (bytes.byteLength < headerLength) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seq = view.getUint32(0);
  const ack = view.getUint32(4);
  const count = view.getUint16(8);
  const messages: Array<BatchMessage> = [];
  let offset = headerLength;
  for (let index = 0; index < count; index += 1) {
    if (offset + 5 > bytes.byteLength) {
      return undefined;
    }
    const kind = bytes[offset] ?? 0;
    if (kind !== controlKind && kind !== appKind) {
      return undefined;
    }
    const length = view.getUint32(offset + 1);
    const start = offset + 5;
    const end = start + length;
    if (end > bytes.byteLength) {
      return undefined;
    }
    messages.push({ kind, bytes: bytes.slice(start, end) });
    offset = end;
  }
  if (offset !== bytes.byteLength) {
    return undefined;
  }
  return { seq, ack, messages };
}

export function encodeControlMessage(text: string): BatchMessage {
  return { kind: controlKind, bytes: new TextEncoder().encode(text) };
}

export function encodeAppMessage(bytes: Uint8Array): BatchMessage {
  return { kind: appKind, bytes };
}

export async function forEachBatchMessage(
  messages: ReadonlyArray<BatchMessage>,
  handlers: {
    readonly control: (text: string) => void | Promise<void>;
    readonly app: (bytes: Uint8Array) => void | Promise<void>;
  },
): Promise<void> {
  for (const message of messages) {
    if (message.kind === controlKind) {
      await handlers.control(new TextDecoder().decode(message.bytes));
    } else if (message.kind === appKind) {
      await handlers.app(message.bytes);
    }
  }
}
