import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BitWriter, BitReader } from '../src/bitstream.mjs';
import { adler32, Blowfish, dhMakeKeyPair, dhSharedSecret } from '../src/crypto.mjs';

test('writeBits/readBits round-trip, LSB-first', () => {
  const w = new BitWriter();
  w.writeBits(1, 1);
  w.writeBits(3, 5); // 0b101
  w.writeBits(8, 0xab);
  w.writeBits(16, 0x1234);
  w.writeBits(32, 0xdeadbeef);
  const r = new BitReader(w.toBuffer(), w.bitLength);
  assert.equal(r.readBits(1), 1);
  assert.equal(r.readBits(3), 5);
  assert.equal(r.readBits(8), 0xab);
  assert.equal(r.readBits(16), 0x1234);
  assert.equal(r.readBits(32) >>> 0, 0xdeadbeef);
});

test('writeBits LSB-first byte layout', () => {
  // Writing 0x01 in 1 bit then 0x00 in 7 bits -> byte 0x01.
  const w = new BitWriter();
  w.writeBits(1, 1);
  w.writeBits(7, 0);
  assert.deepEqual([...w.toBuffer()], [0x01]);
  // Writing value 0xAB as 8 bits yields exactly byte 0xAB.
  const w2 = new BitWriter();
  w2.writeBits(8, 0xab);
  assert.deepEqual([...w2.toBuffer()], [0xab]);
});

test('writeBitsPack/readBitsPack round-trip across bin boundaries', () => {
  const values = [0, 1, 2, 3, 7, 8, 15, 16, 100, 1000, 65535, 65536, 20110503, 0xffffffff];
  for (const minbits of [1, 2, 5, 8]) {
    const w = new BitWriter();
    for (const v of values) w.writeBitsPack(minbits, v);
    const r = new BitReader(w.toBuffer(), w.bitLength);
    for (const v of values) {
      assert.equal(r.readBitsPack(minbits) >>> 0, v >>> 0, `minbits=${minbits} v=${v}`);
    }
  }
});

test('bitsPack(1, 20110503) protocol-version round-trips', () => {
  const w = new BitWriter();
  w.writeBitsPack(1, 20110503);
  const r = new BitReader(w.toBuffer(), w.bitLength);
  assert.equal(r.readBitsPack(1) >>> 0, 20110503);
});

test('writeString/readString round-trip with bit shift', () => {
  const w = new BitWriter();
  w.writeBits(3, 5); // misalign
  w.writeString('Hello, DbServer!');
  w.writeString('');
  const r = new BitReader(w.toBuffer(), w.bitLength);
  assert.equal(r.readBits(3), 5);
  assert.equal(r.readString(), 'Hello, DbServer!');
  assert.equal(r.readString(), '');
});

test('bitsArray byte-aligns then round-trips', () => {
  const w = new BitWriter();
  w.writeBits(3, 5); // force misalignment before the array
  const payload = Buffer.from([0x01, 0x02, 0xfe, 0xff]);
  w.writeBitsArray(payload.length * 8, payload);
  const r = new BitReader(w.toBuffer(), w.bitLength);
  assert.equal(r.readBits(3), 5);
  const got = r.readBitsArray(payload.length * 8);
  assert.deepEqual([...got], [...payload]);
});

test('adler32 known vector (Wikipedia)', () => {
  assert.equal(adler32(Buffer.from('Wikipedia', 'latin1')) >>> 0, 0x11e60398);
});

test('blowfish zero-key/zero-block matches C little-endian path', () => {
  const bf = new Blowfish();
  bf.init(Buffer.from('0000000000000000', 'hex'));
  const buf = Buffer.from('0000000000000000', 'hex');
  bf.encrypt(buf, 0, 8);
  // Standard BE vector 4ef997456198dd78; our LE-word path emits byte-reversed words.
  assert.equal(buf.toString('hex'), '4597f94e78dd9861');
});

test('blowfish encrypt/decrypt inverse', () => {
  const key = Buffer.from('0123456789abcdef', 'hex');
  const enc = new Blowfish();
  enc.init(key);
  const dec = new Blowfish();
  dec.init(key);
  const original = Buffer.from('deadbeefcafef00d1122334455667788', 'hex');
  const buf = Buffer.from(original);
  enc.encrypt(buf, 0, buf.length);
  assert.notDeepEqual([...buf], [...original]);
  dec.decrypt(buf, 0, buf.length);
  assert.deepEqual([...buf], [...original]);
});

test('diffie-hellman agreement is symmetric', () => {
  const a = dhMakeKeyPair();
  const b = dhMakeKeyPair();
  const secretA = dhSharedSecret(a.privateKey, b.publicKey);
  const secretB = dhSharedSecret(b.privateKey, a.publicKey);
  assert.deepEqual([...secretA], [...secretB]);
  assert.equal(a.publicKey.length, 64);
  assert.equal(secretA.length, 64);
});

test('negotiated Blowfish keys match on both ends (encrypt handshake)', async () => {
  const { blowfishFromSharedSecret } = await import('../src/crypto.mjs');
  // Simulate the SERVER_ACK / CLIENT_ACK public-key exchange: both sides derive
  // the shared secret, MD5 it, and key Blowfish. A block encrypted by one side
  // must decrypt on the other.
  const server = dhMakeKeyPair();
  const client = dhMakeKeyPair();
  const serverSecret = dhSharedSecret(server.privateKey, client.publicKey);
  const clientSecret = dhSharedSecret(client.privateKey, server.publicKey);
  assert.deepEqual([...serverSecret], [...clientSecret]);

  const serverBf = blowfishFromSharedSecret(serverSecret);
  const clientBf = blowfishFromSharedSecret(clientSecret);

  const plain = Buffer.from('DBQuery encrypted payload block!', 'latin1'); // 32 bytes
  const buf = Buffer.from(plain);
  serverBf.encrypt(buf, 0, buf.length); // "server" encrypts
  assert.notDeepEqual([...buf], [...plain]);
  clientBf.decrypt(buf, 0, buf.length); // "client" decrypts
  assert.deepEqual([...buf], [...plain]);
});
