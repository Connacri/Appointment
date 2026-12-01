/** Canonical APPPAKE1 framing shared by Windows native and Android TCP adapters. */

export const MAX_PAKE_CONTEXT_BYTES = 4658;
export const MAX_PAKE_FRAME_BYTES = 15 + MAX_PAKE_CONTEXT_BYTES;
const HEADER_BYTES = 15;
const MAGIC = new TextEncoder().encode('APPPAKE1');

export type PakeWireMessage =
  | { type: 'inviteContext'; contextWire: Uint8Array }
  | { type: 'joinerShare'; shareP: Uint8Array }
  | { type: 'verifierProof'; shareV: Uint8Array; confirmV: Uint8Array }
  | { type: 'joinerProof'; confirmP: Uint8Array }
  | { type: 'accepted'; transcriptHash: Uint8Array };

function payloadFor(message: PakeWireMessage): { kind: number; payload: Uint8Array } {
  switch (message.type) {
    case 'inviteContext':
      if (message.contextWire.length < 1 || message.contextWire.length > MAX_PAKE_CONTEXT_BYTES) {
        throw new Error('PAKE invite context length is outside the permitted range.');
      }
      return { kind: 1, payload: message.contextWire };
    case 'joinerShare':
      if (message.shareP.length !== 65) throw new Error('PAKE joiner share must contain 65 bytes.');
      return { kind: 2, payload: message.shareP };
    case 'verifierProof': {
      if (message.shareV.length !== 65 || message.confirmV.length !== 32) {
        throw new Error('PAKE verifier proof has an invalid share or confirmation length.');
      }
      const payload = new Uint8Array(97);
      payload.set(message.shareV);
      payload.set(message.confirmV, 65);
      return { kind: 3, payload };
    }
    case 'joinerProof':
      if (message.confirmP.length !== 32) throw new Error('PAKE joiner confirmation must contain 32 bytes.');
      return { kind: 4, payload: message.confirmP };
    case 'accepted':
      if (message.transcriptHash.length !== 32) throw new Error('PAKE transcript hash must contain 32 bytes.');
      return { kind: 5, payload: message.transcriptHash };
  }
}

export function encodePakeWireMessage(message: PakeWireMessage): Uint8Array {
  const { kind, payload } = payloadFor(message);
  const frame = new Uint8Array(HEADER_BYTES + payload.length);
  const view = new DataView(frame.buffer);
  frame.set(MAGIC, 0);
  view.setUint16(8, 1, false);
  frame[10] = kind;
  view.setUint32(11, payload.length, false);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

export function decodePakeWireMessage(frame: Uint8Array): PakeWireMessage {
  if (frame.length < HEADER_BYTES || frame.length > MAX_PAKE_FRAME_BYTES
    || MAGIC.some((value, index) => frame[index] !== value)) {
    throw new Error('Invalid APPPAKE1 frame header or size.');
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (view.getUint16(8, false) !== 1) throw new Error('Unsupported PAKE wire version.');
  const kind = frame[10];
  const payloadLength = view.getUint32(11, false);
  if (payloadLength > MAX_PAKE_CONTEXT_BYTES
    || HEADER_BYTES + payloadLength !== frame.length) {
    throw new Error('PAKE frame length does not match its bounded payload.');
  }
  const payload = frame.slice(HEADER_BYTES);
  switch (kind) {
    case 1:
      if (payload.length < 1) throw new Error('PAKE invite context is empty.');
      return { type: 'inviteContext', contextWire: payload };
    case 2:
      if (payload.length !== 65) throw new Error('PAKE joiner share has an invalid length.');
      return { type: 'joinerShare', shareP: payload };
    case 3:
      if (payload.length !== 97) throw new Error('PAKE verifier proof has an invalid length.');
      return { type: 'verifierProof', shareV: payload.slice(0, 65), confirmV: payload.slice(65) };
    case 4:
      if (payload.length !== 32) throw new Error('PAKE joiner proof has an invalid length.');
      return { type: 'joinerProof', confirmP: payload };
    case 5:
      if (payload.length !== 32) throw new Error('PAKE acceptance transcript has an invalid length.');
      return { type: 'accepted', transcriptHash: payload };
    default:
      throw new Error('Unknown PAKE wire message type.');
  }
}

export function encodePakeWireMessageBase64(message: PakeWireMessage): string {
  const frame = encodePakeWireMessage(message);
  let binary = '';
  for (const byte of frame) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodePakeWireMessageBase64(encoded: string): PakeWireMessage {
  if (!encoded || encoded.length > Math.ceil(MAX_PAKE_FRAME_BYTES / 3) * 4) {
    throw new Error('Encoded PAKE frame exceeds its maximum size.');
  }
  const binary = atob(encoded);
  const frame = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  let canonical = '';
  for (const byte of frame) canonical += String.fromCharCode(byte);
  if (btoa(canonical) !== encoded) throw new Error('PAKE frame Base64 is not canonical.');
  return decodePakeWireMessage(frame);
}
