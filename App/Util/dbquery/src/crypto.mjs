// Cryptographic primitives, ported from the C network stack.
//
//   cryptAdler32 / cryptAdler32Str  (crypt.cpp, via CryptoPP Adler32)
//   Blowfish                        (blowfish.c, Paul Kocher's reference impl)
//   Diffie-Hellman key agreement    (crypt.cpp, CryptoPP DH, P/G below)
//
// The C stack uses these for the optional per-link Blowfish encryption that is
// negotiated during the connect handshake. The DB link in the original dbquery
// tool runs with -noencrypt, but a DBServer may still request encryption via
// the SERVER_ACK bit, so the full path is implemented here.

import crypto from 'node:crypto';
import { DH_P, DH_G, DH_KEY_BYTES } from './constants.mjs';

// --- Adler-32 ----------------------------------------------------------------
// Standard Adler-32 (sum form). Returns (b << 16) | a as a number.
export function adler32(buf, start = 0, end = buf.length) {
  let a = 1;
  let b = 0;
  for (let i = start; i < end; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return (((b << 16) | a) >>> 0);
}

// Wire form of the packet checksum. The C stack's cryptAdler32 is CryptoPP's
// Adler32, whose Final() writes the digest big-endian: [b_hi, b_lo, a_hi, a_lo].
// The sender stores those 4 bytes directly at buf[4..8]. Our framing uses
// writeUInt32LE/readUInt32LE for the header, so we byte-swap the standard
// (b<<16)|a value here to make the little-endian store emit CryptoPP's byte
// order. (Verified byte-for-byte against the native DBQuery client's connect.)
export function adler32Wire(buf, start = 0, end = buf.length) {
  const v = adler32(buf, start, end);
  // byteswap32
  return (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff)) >>> 0;
}

// --- Blowfish ----------------------------------------------------------------
// Faithful port of blowfish.c. On a little-endian host the C code treats the
// buffer as a stream of little-endian 32-bit words and encrypts each 64-bit
// (two-word) block with need_swap = 0. We reproduce that exactly.

const ORIG_P = [
  0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
  0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89,
  0x452821e6, 0x38d01377, 0xbe5466cf, 0x34e90c6c,
  0xc0ac29b7, 0xc97c50dd, 0x3f84d5b5, 0xb5470917,
  0x9216d5d9, 0x8979fb1b,
];

// The S-boxes are the fractional part of pi; generate them lazily from the
// reference constants embedded in blowfish.c. To avoid pasting 1024 values we
// derive them from Node's own Blowfish? Node has no Blowfish. Instead we keep
// the canonical initial S-boxes in a compact base64 blob generated from the C
// ORIG_S table (verified against blowfish.c).
import { ORIG_S } from './blowfish_sbox.mjs';

const N = 16;

function u32(x) {
  return x >>> 0;
}

export class Blowfish {
  constructor() {
    this.P = ORIG_P.slice();
    this.S = ORIG_S.map((row) => row.slice());
  }

  _F(x) {
    const d = x & 0xff;
    x >>>= 8;
    const c = x & 0xff;
    x >>>= 8;
    const b = x & 0xff;
    x >>>= 8;
    const a = x & 0xff;
    let y = u32(this.S[0][a] + this.S[1][b]);
    y = u32(y ^ this.S[2][c]);
    y = u32(y + this.S[3][d]);
    return y;
  }

  _encryptBlock(xl, xr) {
    let Xl = u32(xl);
    let Xr = u32(xr);
    for (let i = 0; i < N; i++) {
      Xl = u32(Xl ^ this.P[i]);
      Xr = u32(this._F(Xl) ^ Xr);
      const t = Xl; Xl = Xr; Xr = t;
    }
    const t = Xl; Xl = Xr; Xr = t;
    Xr = u32(Xr ^ this.P[N]);
    Xl = u32(Xl ^ this.P[N + 1]);
    return [Xl, Xr];
  }

  _decryptBlock(xl, xr) {
    let Xl = u32(xl);
    let Xr = u32(xr);
    for (let i = N + 1; i > 1; i--) {
      Xl = u32(Xl ^ this.P[i]);
      Xr = u32(this._F(Xl) ^ Xr);
      const t = Xl; Xl = Xr; Xr = t;
    }
    const t = Xl; Xl = Xr; Xr = t;
    Xr = u32(Xr ^ this.P[1]);
    Xl = u32(Xl ^ this.P[0]);
    return [Xl, Xr];
  }

  // cryptBlowfishInit(key bytes). Key schedule reads 4 key bytes big-endian
  // into each word (data = (data << 8) | key[j]).
  init(keyBytes) {
    const keyLen = keyBytes.length;
    let j = 0;
    for (let i = 0; i < N + 2; i++) {
      let data = 0;
      for (let k = 0; k < 4; k++) {
        data = u32((data << 8) | keyBytes[j]);
        j++;
        if (j >= keyLen) j = 0;
      }
      this.P[i] = u32(this.P[i] ^ data);
    }
    let datal = 0;
    let datar = 0;
    for (let i = 0; i < N + 2; i += 2) {
      [datal, datar] = this._encryptBlock(datal, datar);
      this.P[i] = datal;
      this.P[i + 1] = datar;
    }
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < 256; k += 2) {
        [datal, datar] = this._encryptBlock(datal, datar);
        this.S[i][k] = datal;
        this.S[i][k + 1] = datar;
      }
    }
  }

  // cryptBlowfishInitU32(key U32[], len): little-endian host -> raw bytes.
  initU32(words) {
    const buf = Buffer.alloc(words.length * 4);
    for (let i = 0; i < words.length; i++) buf.writeUInt32LE(words[i] >>> 0, i * 4);
    this.init(buf);
  }

  // Encrypt in place: buffer interpreted as little-endian U32 words, two per
  // 64-bit block. len must be a multiple of 8 (guaranteed by blowfishPad).
  encrypt(buf, start, len) {
    const numWords = len >> 2;
    for (let i = 0; i < numWords; i += 2) {
      const xl = buf.readUInt32LE(start + i * 4);
      const xr = buf.readUInt32LE(start + (i + 1) * 4);
      const [ol, or] = this._encryptBlock(xl, xr);
      buf.writeUInt32LE(ol, start + i * 4);
      buf.writeUInt32LE(or, start + (i + 1) * 4);
    }
  }

  decrypt(buf, start, len) {
    const numWords = len >> 2;
    for (let i = 0; i < numWords; i += 2) {
      const xl = buf.readUInt32LE(start + i * 4);
      const xr = buf.readUInt32LE(start + (i + 1) * 4);
      const [ol, or] = this._decryptBlock(xl, xr);
      buf.writeUInt32LE(ol, start + i * 4);
      buf.writeUInt32LE(or, start + (i + 1) * 4);
    }
  }
}

// --- Diffie-Hellman ----------------------------------------------------------
// crypt.cpp uses CryptoPP DH over P=143957385117416095198798092915178010143,
// G=2. Public/private keys travel as fixed 512-bit (64-byte) little-endian
// buffers on the wire (pktSendBitsArray(pak, 512, key)). We implement the
// agreement directly with BigInt.

function bigIntToLEBuffer(n, byteLen) {
  const out = Buffer.alloc(byteLen);
  let v = n;
  for (let i = 0; i < byteLen; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function leBufferToBigInt(buf) {
  let v = 0n;
  for (let i = buf.length - 1; i >= 0; i--) {
    v = (v << 8n) | BigInt(buf[i]);
  }
  return v;
}

function modPow(base, exp, mod) {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

// Generate a DH key pair. Returns { privateKey: Buffer(64), publicKey: Buffer(64) }
// Both are little-endian, zero-padded to 512 bits to match the wire format.
export function dhMakeKeyPair() {
  // Private exponent in [2, P-2].
  let priv;
  do {
    const rnd = crypto.randomBytes(16); // 128-bit, < P range reasonably
    priv = leBufferToBigInt(rnd) % (DH_P - 2n);
  } while (priv < 2n);
  const pub = modPow(DH_G, priv, DH_P);
  return {
    privateKey: bigIntToLEBuffer(priv, DH_KEY_BYTES),
    publicKey: bigIntToLEBuffer(pub, DH_KEY_BYTES),
  };
}

// Compute the shared secret from our private key and their public key.
// Returns a Buffer(64) little-endian, matching cryptMakeSharedSecret output.
export function dhSharedSecret(privateKey, theirPublicKey) {
  const priv = leBufferToBigInt(privateKey);
  const theirPub = leBufferToBigInt(theirPublicKey);
  const secret = modPow(theirPub, priv, DH_P);
  return bigIntToLEBuffer(secret, DH_KEY_BYTES);
}

// Derive the Blowfish key from a shared secret: MD5(shared_secret[64]) -> 16 bytes.
// Matches net_link.c: cryptMD5Update(shared_secret, 512/8); cryptMD5Final(md5_buf);
// cryptBlowfishInitU32(ctx, md5_buf, 4).
export function blowfishFromSharedSecret(sharedSecret64) {
  const md5 = crypto.createHash('md5').update(sharedSecret64).digest(); // 16 bytes
  const bf = new Blowfish();
  bf.init(md5); // 16-byte key, same bytes cryptBlowfishInitU32 would feed on LE
  return bf;
}

export function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}
