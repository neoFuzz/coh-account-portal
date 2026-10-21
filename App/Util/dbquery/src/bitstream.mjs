// BitStream: a faithful port of libs/UtilitiesLib/src/components/BitStream.c
//
// Bit ordering is LSB-first: bsWriteBits() places bit i of `val` at ascending
// cursor positions within each byte (bit 0 = least significant bit of the byte).
// bsWriteBitsPack()/bsReadBitsPack() implement the variable-length packing used
// throughout the protocol. Strings are raw byte runs written at the current bit
// shift and terminated by a NUL byte.
//
// This implementation operates purely on whole bits (not the 32-bit windowed
// copies the C code uses for speed); the observable bit layout is identical.

export class BitWriter {
  constructor() {
    this._bytes = [0];
    this._bitLength = 0; // total bits written
  }

  get bitLength() {
    return this._bitLength;
  }

  _ensure(byteIndex) {
    while (this._bytes.length <= byteIndex) this._bytes.push(0);
  }

  // bsWriteBits(numbits, val): write the low `numbits` bits of val, LSB-first.
  writeBits(numbits, val) {
    if (numbits === 0) return;
    if (numbits < 0 || numbits > 32) throw new RangeError(`writeBits numbits=${numbits}`);
    // Treat val as unsigned 32-bit.
    val = val >>> 0;
    for (let i = 0; i < numbits; i++) {
      const bit = (val >>> i) & 1;
      const pos = this._bitLength;
      const byteIndex = pos >>> 3;
      const bitInByte = pos & 7;
      this._ensure(byteIndex);
      if (bit) this._bytes[byteIndex] |= (1 << bitInByte);
      this._bitLength++;
    }
  }

  // bsWriteBitsPack(minbits, val)
  writeBitsPack(minbits, val) {
    val = val >>> 0;
    for (;;) {
      const bitmask = minbits >= 32 ? 0xffffffff : ((1 << minbits) - 1) >>> 0;
      if (val < bitmask || minbits >= 32) {
        this.writeBits(minbits, val);
        break;
      }
      this.writeBits(minbits, bitmask);
      minbits <<= 1;
      if (minbits > 32) minbits = 32;
      val = (val - bitmask) >>> 0;
    }
  }

  // bsWriteString(str): write bytes at the current bit shift, NUL-terminated.
  // Accepts a JS string (encoded latin1/binary to preserve bytes) or a Buffer.
  writeString(str) {
    const bytes = Buffer.isBuffer(str) ? str : Buffer.from(String(str), 'latin1');
    for (let i = 0; i < bytes.length; i++) this.writeBits(8, bytes[i]);
    this.writeBits(8, 0); // NUL terminator
  }

  // Align the write cursor to the next byte boundary (padding with zero bits).
  alignByte() {
    while (this._bitLength & 7) {
      this._bitLength++;
      const byteIndex = (this._bitLength - 1) >>> 3;
      this._ensure(byteIndex);
    }
  }

  // Write a raw bit array of `numbits` from a Buffer. Mirrors bsWriteBitsArray:
  // byte-aligns the cursor, copies ceil(numbits/8) whole bytes into the buffer,
  // but advances the logical bitLength by EXACTLY numbits (not fullBytes*8).
  // This matters: the recorded bitLength is what goes in the packet header, and
  // the C stack records the exact bit count here (BitStream.c: bitLength += numbits).
  writeBitsArray(numbits, buf) {
    this.alignByte();
    const fullBytes = (numbits + 7) >> 3;
    const startBit = this._bitLength;
    // Lay down the whole bytes (so the trailing partial byte's spare bits are
    // present in the buffer, as C's memcpy does).
    for (let i = 0; i < fullBytes; i++) this.writeBits(8, buf[i] || 0);
    // Then correct the logical length to exactly numbits past the aligned start.
    this._bitLength = startBit + numbits;
  }

  // --- Typed ("debug info") variants -----------------------------------------
  // When a packet has hasDebugInfo set, the C stack routes every pktSendBits*
  // through bsTypedWriteXxx (BitStream.c), which prepends a DataTypeBitLength(3)
  // type tag and a DataLengthMinBits(5) length before the value. BitType enum:
  //   BS_BITS=3, BS_PACKEDBITS=4, BS_BITARRAY=5, BS_STRING=6, BS_F32=7.

  // bsTypedWriteBits
  writeBitsTyped(numbits, val) {
    this.writeBits(BS_DATATYPE_BITS, BS_BITS);
    this.writeBitsPack(BS_DATALEN_MINBITS, numbits);
    this.writeBits(numbits, val);
  }

  // bsTypedWriteBitsPack
  writeBitsPackTyped(minbits, val) {
    this.writeBits(BS_DATATYPE_BITS, BS_PACKEDBITS);
    this.writeBitsPack(BS_DATALEN_MINBITS, minbits);
    this.writeBitsPack(minbits, val);
  }

  // bsTypedWriteBitsArray
  writeBitsArrayTyped(numbits, buf) {
    this.writeBits(BS_DATATYPE_BITS, BS_BITARRAY);
    this.writeBitsPack(BS_DATALEN_MINBITS, numbits);
    this.writeBitsArray(numbits, buf);
  }

  // bsTypedWriteString
  writeStringTyped(str) {
    const bytes = Buffer.isBuffer(str) ? str : Buffer.from(String(str), 'latin1');
    this.writeBits(BS_DATATYPE_BITS, BS_STRING);
    this.writeBitsPack(BS_DATALEN_MINBITS, bytes.length);
    this.writeString(bytes);
  }

  // --- pkt-level mode-aware dispatch (mirrors pktSendBits*) -------------------
  // Pick raw or typed based on this._typed. The command layer writes through
  // these so its payload matches the packet's hasDebugInfo mode.
  pktWriteBits(numbits, val) { this._typed ? this.writeBitsTyped(numbits, val) : this.writeBits(numbits, val); }
  pktWriteBitsPack(minbits, val) { this._typed ? this.writeBitsPackTyped(minbits, val) : this.writeBitsPack(minbits, val); }
  pktWriteBitsArray(numbits, buf) { this._typed ? this.writeBitsArrayTyped(numbits, buf) : this.writeBitsArray(numbits, buf); }
  pktWriteString(str) { this._typed ? this.writeStringTyped(str) : this.writeString(str); }

  // Return the written bits as a Buffer (ceil(bitLength / 8) bytes).
  toBuffer() {
    const byteLen = (this._bitLength + 7) >> 3;
    return Buffer.from(this._bytes.slice(0, byteLen));
  }
}

// Typed-mode (debug info) constants from BitStream.c.
export const BS_BITS = 3;
export const BS_PACKEDBITS = 4;
export const BS_BITARRAY = 5;
export const BS_STRING = 6;
export const BS_F32 = 7;
export const BS_DATATYPE_BITS = 3; // DataTypeBitLength
export const BS_DATALEN_MINBITS = 5; // DataLengthMinBits

export class BitReader {
  // `buf` is a Buffer; `bitLength` defaults to buf.length * 8.
  constructor(buf, bitLength = buf.length * 8) {
    this._buf = buf;
    this._bitLength = bitLength;
    this._pos = 0; // bit cursor
    this.error = null;
  }

  get bitPosition() {
    return this._pos;
  }

  get bitsRemaining() {
    return this._bitLength - this._pos;
  }

  // bsReadBits(numbits): read `numbits` bits LSB-first, return unsigned.
  readBits(numbits) {
    if (numbits === 0) return 0;
    if (this._pos + numbits > this._bitLength) {
      this.error = 'overrun';
      return 0;
    }
    let val = 0;
    for (let i = 0; i < numbits; i++) {
      const pos = this._pos;
      const byteIndex = pos >>> 3;
      const bitInByte = pos & 7;
      const bit = (this._buf[byteIndex] >>> bitInByte) & 1;
      if (bit) val |= (1 << i);
      this._pos++;
    }
    return val >>> 0;
  }

  // bsReadBitsPack(minbits). Note the C terminates on `minbits == 32`
  // (after doubling), not `>=`, and accumulates the base from each full mask.
  readBitsPack(minbits) {
    let base = 0;
    for (;;) {
      const val = this.readBits(minbits);
      if (this.error) return 0;
      const bitmask = minbits >= 32 ? 0xffffffff : ((1 << minbits) - 1) >>> 0;
      if (val < bitmask || minbits === 32) {
        return (val + base) >>> 0;
      }
      base = (base + bitmask) >>> 0;
      minbits <<= 1;
      if (minbits > 32) minbits = 32;
    }
  }

  // bsReadString(): read a NUL-terminated byte run at the current bit shift.
  // Returns a latin1 string (preserves raw bytes 1:1).
  readString() {
    const out = [];
    for (;;) {
      if (this._pos + 8 > this._bitLength) {
        this.error = 'overrun';
        break;
      }
      const c = this.readBits(8);
      if (c === 0) break;
      out.push(c);
    }
    return Buffer.from(out).toString('latin1');
  }

  // Skip to the next byte boundary (used before byte-aligned payloads).
  alignByte() {
    if (this._pos & 7) this._pos = (this._pos + 7) & ~7;
  }

  // Read a byte-aligned run of bytes covering `numbits` bits into a Buffer.
  // Mirrors bsReadBitsArray, which byte-aligns the cursor first.
  readBitsArray(numbits) {
    this.alignByte();
    const fullBytes = (numbits + 7) >> 3;
    const out = [];
    for (let i = 0; i < fullBytes; i++) out.push(this.readBits(8));
    return Buffer.from(out);
  }

  // --- Typed ("debug info") variants -----------------------------------------
  // Mirror bsTypedReadXxx: read the DataTypeBitLength(3) tag and
  // DataLengthMinBits(5) length, then the value. We tolerate (don't assert) a
  // type/length mismatch, matching a client with g_bAssertOnBitStreamError off.

  readBitsTyped(numbits) {
    this.readBits(BS_DATATYPE_BITS); // type tag (BS_BITS)
    this.readBitsPack(BS_DATALEN_MINBITS); // length
    return this.readBits(numbits);
  }

  readBitsPackTyped(minbits) {
    this.readBits(BS_DATATYPE_BITS); // type tag (BS_PACKEDBITS)
    this.readBitsPack(BS_DATALEN_MINBITS); // minbits echo
    return this.readBitsPack(minbits);
  }

  readBitsArrayTyped(numbits) {
    this.readBits(BS_DATATYPE_BITS); // type tag (BS_BITARRAY)
    this.readBitsPack(BS_DATALEN_MINBITS); // length
    return this.readBitsArray(numbits);
  }

  readStringTyped() {
    this.readBits(BS_DATATYPE_BITS); // type tag (BS_STRING)
    this.readBitsPack(BS_DATALEN_MINBITS); // length
    return this.readString();
  }

  // --- pkt-level mode-aware dispatch (mirrors pktGetBits*) --------------------
  // These pick raw or typed based on this._typed (the packet's hasDebugInfo).
  // The "pkt" layer (command/control parsing) uses these; raw readBits* remain
  // the always-raw primitives the typed readers build on.
  pktReadBits(numbits) { return this._typed ? this.readBitsTyped(numbits) : this.readBits(numbits); }
  pktReadBitsPack(minbits) { return this._typed ? this.readBitsPackTyped(minbits) : this.readBitsPack(minbits); }
  pktReadBitsArray(numbits) { return this._typed ? this.readBitsArrayTyped(numbits) : this.readBitsArray(numbits); }
  pktReadString() { return this._typed ? this.readStringTyped() : this.readString(); }
}
