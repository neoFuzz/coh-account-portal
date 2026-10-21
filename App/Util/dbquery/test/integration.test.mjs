// End-to-end test against a mock DBServer running on loopback TCP.
//
// The mock decodes the client's framed packets with the same BitReader the real
// server-side C code would use (same bit layout) and replies with correctly
// framed packets. This exercises the full stack: connect handshake, the DB
// INITIAL_CONNECT handshake, and a REQ_CONTAINERS / DBSERVER_CONTAINERS
// round-trip, proving frame <-> unframe symmetry and the command layer.
//
// NOTE: this validates internal protocol consistency. Byte-level interop with
// the real C DBServer additionally relies on the primitives verified in
// codec.test.mjs (adler32, blowfish, bitsPack) matching the C sources, which
// they do.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { BitWriter, BitReader } from '../src/bitstream.mjs';
import { adler32Wire } from '../src/crypto.mjs';
import { blowfishPad } from '../src/transport.mjs';
import { DBQueryClient } from '../src/command.mjs';
import {
  COMM_CONNECT,
  COMM_CONTROLCOMMAND,
  COMM_MAX_CMD,
  COMM_OLDMAX_CMD,
  COMMCONTROL_CONNECT,
  COMMCONTROL_CONNECT_SERVER_ACK,
  COMMCONTROL_CONNECT_CLIENT_ACK,
  COMMCONTROL_CONNECT_SERVER_ACK_ACK,
  DBCLIENT_INITIAL_CONNECT,
  DBCLIENT_REQ_CONTAINERS,
  DBSERVER_TIMEOFFSET,
  DBSERVER_CONTAINERS,
} from '../src/constants.mjs';

const PACKET_HEADER_SIZE = 8;

// Minimal server-side packet decoder matching pktUnwrap for our fixed options.
function decodePacket(buf, serverVersion) {
  const bitLength = buf.readUInt32LE(0);
  const r = new BitReader(buf, bitLength);
  r._pos = 64; // skip the 8-byte header
  const hasDebugInfo = r.readBits(1);
  r._typed = !!hasDebugInfo; // subsequent fields are typed-encoded when set
  const id = r.pktReadBits(32);
  const sibCount = r.pktReadBitsPack(1);
  if (sibCount) {
    r.pktReadBitsPack(1);
    r.pktReadBits(32);
  }
  const numAcks = r.pktReadBitsPack(1);
  if (numAcks) {
    let a = r.pktReadBits(32);
    for (let i = 1; i < numAcks; i++) a += r.pktReadBitsPack(1) + 1;
  }
  // compress / ordered depend on the negotiated version.
  const flags = versionFlags(serverVersion);
  if (flags.compressionAllowed) r.pktReadBits(1);
  if (flags.orderedAllowed) {
    const ordered = r.pktReadBits(1);
    if (ordered) {
      const bin = r.readBits(2);
      r.readBits([2, 10, 24, 32][bin]);
    }
  }
  // Typed payload bit-array carries a tag+length before the aligned data.
  if (r._typed) {
    r.readBits(3); // BS_BITARRAY tag
    r.readBitsPack(5); // array bit length
  }
  r.alignByte();
  return { id, hasDebugInfo, reader: r };
}

function versionFlags(ver) {
  if (ver >= 4) return { compressionAllowed: true, controlCommandsSeparate: true, orderedAllowed: ver >= 5 };
  return { compressionAllowed: false, controlCommandsSeparate: false, orderedAllowed: false };
}

// Server-side framing (mirror of NetLink._frame) at a given version.
// Server-side framing. `writeWrapper` writes the NetLink wrapper; `build`
// writes the payload bits (including the command/control prefix).
let serverId = 0;
function frameRaw(serverVersion, isConnect, build, debugInfo = false) {
  const w = new BitWriter();
  w._typed = !!debugInfo;
  w.writeBits(32, 0); // bitLength placeholder
  w.writeBits(32, 0); // checksum placeholder
  w.writeBits(1, debugInfo ? 1 : 0); // hasDebugInfo (raw)
  w.pktWriteBits(32, ++serverId);
  w.pktWriteBitsPack(1, 0); // sib_count
  w.pktWriteBitsPack(1, 0); // numAcks
  const flags = versionFlags(serverVersion);
  if (flags.compressionAllowed && !isConnect) w.pktWriteBits(1, 0);
  if (flags.orderedAllowed && !isConnect) w.pktWriteBits(1, 0);

  const payload = new BitWriter();
  payload._typed = !!debugInfo;
  build(payload, flags);
  w.pktWriteBitsArray(payload.bitLength, payload.toBuffer());

  const bitLength = w.bitLength;
  const paddedLen = blowfishPad((bitLength + 7) >> 3);
  const out = Buffer.alloc(paddedLen);
  w.toBuffer().copy(out, 0);
  out.writeUInt32LE(bitLength >>> 0, 0);
  out.writeUInt32LE(adler32Wire(out, 8, paddedLen) >>> 0, 4);
  return out;
}

// An application command frame: payload begins with pktSendCmd(bitsPack cmd),
// followed by two 32-bit cookie fields (the server runs cookieEcho on the link).
function frameCommand(serverVersion, cmd, build, debugInfo = false) {
  const flags = versionFlags(serverVersion);
  return frameRaw(serverVersion, false, (w) => {
    if (!flags.controlCommandsSeparate) {
      w.pktWriteBitsPack(1, cmd - COMM_MAX_CMD + COMM_OLDMAX_CMD);
    } else {
      w.pktWriteBitsPack(1, cmd);
    }
    // cookieEcho: two 32-bit fields after the command id.
    w.pktWriteBits(32, 0); // cookie
    w.pktWriteBits(32, 0); // echo
    build(w);
  }, debugInfo);
}

// A control-command frame: payload begins with the control command value.
function frameControl(serverVersion, controlCmd, build, debugInfo = false) {
  const isConnect = controlCmd === COMMCONTROL_CONNECT;
  return frameRaw(serverVersion, isConnect, (w) => {
    const flags = versionFlags(serverVersion);
    if (flags.controlCommandsSeparate && !isConnect) {
      w.pktWriteBitsPack(1, COMM_CONTROLCOMMAND);
      w.pktWriteBitsPack(1, controlCmd);
    } else {
      w.pktWriteBitsPack(1, controlCmd);
    }
    if (build) build(w);
  }, debugInfo);
}

function makeMockServer(characterData) {
  return net.createServer((sock) => {
    let rx = Buffer.alloc(0);
    let version = 0; // handshake runs at version 0
    let serverConnected = false;
        sock.on('error', () => {}); // ignore client teardown resets

    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      for (;;) {
        if (rx.length < PACKET_HEADER_SIZE) return;
        const bitLength = rx.readUInt32LE(0);
        const wholeLen = blowfishPad((bitLength + 7) >> 3);
        if (rx.length < wholeLen) return;
        const packet = Buffer.from(rx.subarray(0, wholeLen));
        rx = rx.subarray(wholeLen);
        handle(packet);
      }
    });

    function handle(packet) {
      const { reader, hasDebugInfo } = decodePacket(packet, version);
      const dbg = !!hasDebugInfo; // reply in the same mode the client used
      let first = reader.pktReadBitsPack(1);

      if (!serverConnected) {
        // Expect COMMCONTROL_CONNECT (value 1). The connect packet is framed at
        // version 0, but like the real server we switch to the requested version
        // immediately after reading it, so the SERVER_ACK and everything after is
        // framed at that version.
        if (first === COMMCONTROL_CONNECT) {
          reader.pktReadBitsPack(1); // connect_id
          const reqVer = reader.pktReadBitsPack(1); // requested network version
          version = reqVer; // apply immediately (real server behavior)
          sock.write(frameControl(version, COMMCONTROL_CONNECT_SERVER_ACK, (w) => {
            w.pktWriteBitsPack(1, 0); // encrypt = 0
          }, dbg));
          return;
        }
        // CLIENT_ACK arrives at the negotiated version. At v>=4 it is nested
        // under a COMM_CONTROLCOMMAND(0) prefix, which decode leaves for us: if
        // `first` is COMM_CONTROLCOMMAND, the real control cmd follows.
        let ctrl = first;
        if (versionFlags(version).controlCommandsSeparate && first === COMM_CONTROLCOMMAND) {
          ctrl = reader.pktReadBitsPack(1);
        }
        if (ctrl === COMMCONTROL_CONNECT_CLIENT_ACK) {
          reader.pktReadBitsPack(1); // encrypt bit
          sock.write(frameControl(version, COMMCONTROL_CONNECT_SERVER_ACK_ACK, undefined, dbg));
          serverConnected = true;
          return;
        }
        return;
      }

      // Connected (version 5, controlCommandsSeparate). first is the command id.
      if (first === COMM_CONTROLCOMMAND) {
        reader.pktReadBitsPack(1); // control subcommand (ignore disconnect etc.)
        return;
      }

      const cmd = first;
      // Client runs cookieSend: two 32-bit cookie fields follow the command id.
      reader.pktReadBits(32); // cookie_send
      reader.pktReadBits(32); // last_cookie_recv

      if (cmd === DBCLIENT_INITIAL_CONNECT) {
        reader.pktReadBitsPack(1); // protocol version
        sock.write(frameCommand(version, DBSERVER_TIMEOFFSET, (w) => {
          w.pktWriteBits(32, 0); // a token time offset payload
        }, dbg));
        return;
      }

      if (cmd === DBCLIENT_REQ_CONTAINERS) {
        const token = reader.pktReadBitsPack(1);
        const listId = reader.pktReadBitsPack(1);
        reader.pktReadBitsPack(1); // cmd (TEMPLOAD_OFFLINE)
        const count = reader.pktReadBitsPack(1);
        const ids = [];
        for (let i = 0; i < count; i++) ids.push(reader.pktReadBitsPack(1));
        sock.write(frameCommand(version, DBSERVER_CONTAINERS, (w) => {
          w.pktWriteBitsPack(1, token); // user_data echoes token
          w.pktWriteBitsPack(1, listId);
          w.pktWriteBitsPack(1, ids.length);
          for (const id of ids) {
            w.pktWriteBitsPack(1, id); // ci.id
            w.pktWriteBitsPack(1, 0); // error_code = 0
            w.pktWriteBitsPack(1, 0); // is_map_xfer
            w.pktWriteBitsPack(1, 0); // is_static_map
            w.pktWriteBitsPack(1, 0); // got_lock
            w.pktWriteBitsPack(1, 0); // delete_me
            w.pktWriteBitsPack(1, 0); // demand_loaded
            w.pktWriteBitsPack(1, 0); // member_count
            w.pktWriteString(characterData);
          }
        }, dbg));
        return;
      }
    }
  });
}

test('mock DBServer: connect handshake + REQ_CONTAINERS round-trip', async () => {
  const characterData = 'Name "TestHero"\nAuthName "player@example"\nLevel 50';
  const server = makeMockServer(characterData);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();

  const client = new DBQueryClient({ host: '127.0.0.1', port, encrypt: false });
  try {
    await client.connect(5000);
    const { containers } = await client.getContainer(3, 12345, 5000);
    assert.equal(containers.length, 1);
    assert.equal(containers[0].id, 12345);
    assert.equal(containers[0].errorCode, 0);
    assert.equal(containers[0].data, characterData);
  } finally {
    client.disconnect();
    await new Promise((res) => server.close(res));
  }
});

// Run the CLI as a child process, resolving with { code, stdout, stderr }.
async function runCli(args, timeoutMs = 15000) {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cliPath = path.join(here, '..', 'src', 'cli.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('CLI timed out'));
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('CLI: -dbquery -get prints container data end-to-end', async () => {
  // NOTE: must use async spawn (not spawnSync) because the mock server runs in
  // this same process; a synchronous child would block the event loop and the
  // server could never answer.
  const characterData = 'Name "SmokeHero"\nLevel 50';
  const server = makeMockServer(characterData);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();

  try {
    const res = await runCli(['-db', '127.0.0.1', '-port', String(port), '-noencrypt', '-dbquery', '-get', '3', '12345']);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Name "SmokeHero"/);
    assert.match(res.stdout, /Level 50/);
  } finally {
    await new Promise((res) => server.close(res));
  }
});

test('CLI: graceful failure when DbServer is unreachable', async () => {
  // Port 1 is not listening; expect a clean non-zero exit, not a crash.
  const res = await runCli(['-db', '127.0.0.1', '-port', '1', '-noencrypt', '-getcharacter', '1'], 20000);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Failed to connect to DbServer/);
});
