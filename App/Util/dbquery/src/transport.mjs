// NetLink: the reliable-messaging transport layer, ported from
//   libs/UtilitiesLib/src/network/{net_link.c, netio_core.c, netio_send.c,
//                                   netio_receive.c, net_version.c}
//
// Wire format (TCP):
//   [8-byte header]  u32 LE bitLength, u32 LE adler32 checksum
//   [body]           bit-packed, length on the wire = blowfishPad(ceil(bitLength/8))
//
// Checksum = adler32(buf[8 .. length]); Blowfish (if enabled) covers buf[4 .. length].
//
// Every application packet is "wrapped": after the 8-byte header the bitstream
// carries hasDebugInfo, a 32-bit truncated packet id, sibling count, piggy-backed
// acks, and (for network version >= 4/5) compress/ordered flags, before the
// actual command payload.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { BitWriter, BitReader, BS_DATATYPE_BITS, BS_DATALEN_MINBITS } from './bitstream.mjs';
import { adler32, adler32Wire, dhMakeKeyPair, dhSharedSecret, blowfishFromSharedSecret } from './crypto.mjs';
import {
  DEFAULT_NETWORK_VERSION,
  COMM_CONNECT,
  COMM_CONTROLCOMMAND,
  COMM_MAX_CMD,
  COMM_OLDMAX_CMD,
  COMMCONTROL_IDLE,
  COMMCONTROL_CONNECT,
  COMMCONTROL_CONNECT_SERVER_ACK,
  COMMCONTROL_CONNECT_CLIENT_ACK,
  COMMCONTROL_CONNECT_SERVER_ACK_ACK,
  COMMCONTROL_DISCONNECT,
  COMMCONTROL_DISCONNECT_ACK,
} from './constants.mjs';

const PACKET_HEADER_SIZE = 8;

// netio_core.c: blowfishPad(num) = 4 + ((num - 4 + 7) & ~7)
export function blowfishPad(num) {
  return 4 + (((num - 4 + 7) & ~7) >>> 0);
}

// net_version.c: flags per network version.
function versionFlags(ver) {
  switch (ver) {
    case 0: return { compressionAllowed: false, controlCommandsSeparate: false, orderedAllowed: false };
    case 1: return { compressionAllowed: true, controlCommandsSeparate: false, orderedAllowed: false };
    case 2:
    case 3: return { compressionAllowed: true, controlCommandsSeparate: false, orderedAllowed: false };
    case 4: return { compressionAllowed: true, controlCommandsSeparate: true, orderedAllowed: false };
    case 5: return { compressionAllowed: true, controlCommandsSeparate: true, orderedAllowed: true };
    default: throw new Error(`Invalid network version ${ver}`);
  }
}

export class NetLink extends EventEmitter {
  constructor({ host, port, encryptionAllowed = true, debug = false, debugInfo = true } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.encryptionAllowed = encryptionAllowed; // whether we will accept server-requested encryption
    this.debug = debug;

    // Network version advertised in the connect body. netConnectEx() steps this
    // down on repeated handshake disconnects; connect() drives that fallback.
    this.advertisedVersion = DEFAULT_NETWORK_VERSION;

    // hasDebugInfo: when true, every pktSendBits* is routed through the typed
    // ("debug info") bitstream encoding (BitStream.c bsTypedWriteXxx), matching a
    // server/client built with sendPacketDebugInfo=1. The live DBServer here is a
    // debug build that only accepts typed packets, so default this on.
    this.sendDebugInfo = debugInfo;

    this.socket = null;
    this.connected = false;
    this.networkVersion = 0;

    // Version-dependent flags (start at version 0 for the handshake).
    Object.assign(this, versionFlags(0));

    // Outgoing packet id counter (net_link.c: pak->id = ++link->nextID).
    this.nextID = 0;

    // Cookie state (net_link.c / netio_send.c). The DB client link runs with
    // cookieSend=1 (dbcomm.c): each application command carries two 32-bit
    // cookie fields (cookie_send, last_cookie_recv), and each received
    // application command carries the server's (cookie, echo) pair. Enabled
    // after the NetLink handshake, before DBCLIENT_INITIAL_CONNECT.
    this.cookieSend = false;
    this.cookie_send = 0;
    this.cookie_recv = 0;
    this.last_cookie_recv = 0;
    // Incoming packet ids we still owe acks for.
    this.idsToAck = [];

    // Encryption state.
    this.encrypt_on = false;
    this.decrypt_on = false;
    this.blowfish = null;
    this.privateKey = null;
    this.publicKey = null;

    // Receive buffering.
    this._rx = Buffer.alloc(0);
    // Sibling (fragmented) packet reassembly, keyed by sib_id.
    this._siblings = new Map();
  }

  _log(...a) {
    if (this.debug) console.error('[netlink]', ...a);
  }

  applyNetworkVersion(ver) {
    Object.assign(this, versionFlags(ver));
    this.networkVersion = ver;
  }

  // --- Low-level framing -----------------------------------------------------

  // Typed-aware write helpers: route to the BitStream "typed" encoding when
  // hasDebugInfo is on (mirrors pktSendBits/pktSendBitsPack/... which check
  // pak->hasDebugInfo), otherwise plain writes.
  _wB(w, n, v) { this.sendDebugInfo ? w.writeBitsTyped(n, v) : w.writeBits(n, v); }
  _wBP(w, m, v) { this.sendDebugInfo ? w.writeBitsPackTyped(m, v) : w.writeBitsPack(m, v); }
  _wBA(w, n, b) { this.sendDebugInfo ? w.writeBitsArrayTyped(n, b) : w.writeBitsArray(n, b); }
  _wS(w, s) { this.sendDebugInfo ? w.writeStringTyped(s) : w.writeString(s); }

  // Build a complete wire packet from a payload BitWriter + command id.
  // Returns the Buffer ready to send. Mirrors pktWrap(): the 8-byte header
  // (bitLength + checksum) is written into the SAME stream as the body, so the
  // recorded bitLength includes those 64 header bits.
  _frame(payloadWriter, cmd) {
    const w = new BitWriter();

    // Header placeholders (filled in after we know the real values). These are
    // raw bsWriteBits in C (not typed).
    w.writeBits(32, 0); // bitLength placeholder
    w.writeBits(32, 0); // checksum placeholder

    // hasDebugInfo bit (raw). If set, the server decodes every subsequent field
    // with the typed encoding.
    w.writeBits(1, this.sendDebugInfo ? 1 : 0);

    // From here, fields go through pktSendBits* -> typed when hasDebugInfo.
    const id = ++this.nextID;
    this._wB(w, 32, id >>> 0);
    this._wBP(w, 1, 0); // sib_count

    // Piggy-backed acks.
    const acks = this._drainAcks();
    this._wBP(w, 1, acks.length);
    if (acks.length) {
      acks.sort((a, b) => (a >>> 0) - (b >>> 0));
      this._wB(w, 32, acks[0] >>> 0);
      for (let i = 1; i < acks.length; i++) {
        const delta = (acks[i] - acks[i - 1] - 1) >>> 0;
        this._wBP(w, 1, delta);
      }
    }

    // compress / ordered flags (not on the connect packet).
    if (this.compressionAllowed && cmd !== COMM_CONNECT) this._wB(w, 1, 0);
    if (this.orderedAllowed && cmd !== COMM_CONNECT) this._wB(w, 1, 0);

    // Append the payload bit-array (pktSendBitsArray -> typed when hasDebugInfo).
    const payloadBuf = payloadWriter.toBuffer();
    this._wBA(w, payloadWriter.bitLength, payloadBuf);

    const bitLength = w.bitLength; // includes the 64 header bits
    const unpaddedLen = (bitLength + 7) >> 3;
    const paddedLen = blowfishPad(unpaddedLen);

    const out = Buffer.alloc(paddedLen);
    w.toBuffer().copy(out, 0);

    // Header: [bitLength u32 LE][checksum u32 LE]
    out.writeUInt32LE(bitLength >>> 0, 0);
    const checksum = adler32Wire(out, 8, paddedLen);
    out.writeUInt32LE(checksum >>> 0, 4);

    if (this.encrypt_on && this.blowfish) {
      this.blowfish.encrypt(out, 4, paddedLen - 4);
    }

    this._log('send', { cmd, id, bitLength, paddedLen, encrypted: this.encrypt_on, typed: this.sendDebugInfo });
    return out;
  }

  _drainAcks() {
    const acks = this.idsToAck;
    this.idsToAck = [];
    return acks;
  }

  // Build the command payload prefix (pktSendCmd) in the given writer.
  _writeCmd(w, cmd) {
    if (!this.controlCommandsSeparate) {
      this._wBP(w, 1, cmd - COMM_MAX_CMD + COMM_OLDMAX_CMD);
    } else {
      this._wBP(w, 1, cmd);
    }
    // Cookies (pktSendCmd): application commands (cmd >= COMM_MAX_CMD) carry two
    // 32-bit cookie fields when the link uses cookieSend. The DB client link does.
    if (cmd >= COMM_MAX_CMD && this.cookieSend) {
      this.cookie_send = (this.cookie_send + 1) >>> 0;
      if (this.cookie_send === 0) this.cookie_send = 1;
      this._wB(w, 32, this.cookie_send);
      this._wB(w, 32, this.last_cookie_recv >>> 0);
    }
  }

  // Build a control-command payload prefix (pktCreateControlCmd).
  _writeControlCmd(w, controlcmd) {
    if (this.controlCommandsSeparate && controlcmd !== COMMCONTROL_CONNECT) {
      this._wBP(w, 1, COMM_CONTROLCOMMAND);
      if (controlcmd !== COMMCONTROL_IDLE) this._wBP(w, 1, controlcmd);
    } else {
      this._wBP(w, 1, controlcmd);
    }
  }

  // --- Public packet send ----------------------------------------------------

  // Send an application command. `build(writer)` fills the payload after the cmd.
  sendCommand(cmd, build) {
    const w = new BitWriter();
    w._typed = this.sendDebugInfo; // command-layer pktWrite* follow the mode
    this._writeCmd(w, cmd);
    if (build) build(w);
    const frame = this._frame(w, cmd);
    this.socket.write(frame);
  }

  sendControl(controlcmd, build) {
    const w = new BitWriter();
    w._typed = this.sendDebugInfo;
    this._writeControlCmd(w, controlcmd);
    if (build) build(w);
    // For wrapping purposes, treat the control command id the same way the C
    // code does: the "cmd" used by pktWrap is the first bitsPack value. For the
    // connect packet that value is COMM_CONNECT.
    const wrapCmd = controlcmd === COMMCONTROL_CONNECT ? COMM_CONNECT : COMM_CONTROLCOMMAND;
    const frame = this._frame(w, wrapCmd);
    this.socket.write(frame);
  }

  // --- Receive path ----------------------------------------------------------

  _onData(chunk) {
    this._rx = Buffer.concat([this._rx, chunk]);
    for (;;) {
      if (this._rx.length < PACKET_HEADER_SIZE) return;
      // Header: [bitLength u32 LE][checksum u32 LE]. bitLength includes the 64
      // header bits, so the whole packet on the wire is:
      //   length = blowfishPad(ceil(bitLength / 8))        (netio_receive.c)
      const bitLength = this._rx.readUInt32LE(0);
      const wholeLen = blowfishPad((bitLength + 7) >> 3);
      if (this._rx.length < wholeLen) return;

      const packet = Buffer.from(this._rx.subarray(0, wholeLen));
      this._rx = this._rx.subarray(wholeLen);
      this._handlePacket(packet, bitLength, wholeLen);
    }
  }

  _handlePacket(buf, bitLength, wholeLen) {
    // Decrypt if needed (buf[4..wholeLen]).
    if (this.decrypt_on && this.blowfish) {
      this.blowfish.decrypt(buf, 4, wholeLen - 4);
    }
    // Verify checksum: wire-order adler32(buf[8..wholeLen]) == header at offset 4.
    const want = buf.readUInt32LE(4);
    const got = adler32Wire(buf, 8, wholeLen);
    if (want !== got) {
      this._log('bad checksum', { want: want.toString(16), got: got.toString(16) });
      // Per C, a bad checksum drops the packet.
      return;
    }

    // The bitstream covers the whole packet (bitLength includes the 64 header
    // bits). The wrapper begins immediately after the header, at bit 64.
    const r = new BitReader(buf, bitLength);
    r._pos = 64;

    // hasDebugInfo bit (raw). If set, every subsequent field is typed-encoded.
    const hasDebugInfo = r.readBits(1);
    // Tag the reader so _dispatch/_handleControl use the matching decode.
    r._typed = !!hasDebugInfo;
    const rB = (n) => (r._typed ? r.readBitsTyped(n) : r.readBits(n));
    const rBP = (m) => (r._typed ? r.readBitsPackTyped(m) : r.readBitsPack(m));

    const id = rB(32);
    // Record this id so we ack it on our next outgoing packet.
    if (this.idsToAck.length === 0 || this.idsToAck[this.idsToAck.length - 1] !== id) {
      this.idsToAck.push(id);
    }

    const sibCount = rBP(1);
    let sibPartnum = -1;
    let sibId = 0;
    if (sibCount) {
      sibPartnum = rBP(1); // sib_partnum
      sibId = rB(32); // sib_id
    }

    const numAcks = rBP(1);
    if (numAcks) {
      let ackId = rB(32);
      for (let i = 1; i < numAcks; i++) {
        ackId += rBP(1) + 1;
      }
    }

    // Flags: the server frames its reply at the version it negotiated (the
    // version we advertised), which may differ from our current handshake-time
    // link version. Parse compress/ordered using the advertised version's flags.
    const sflags = versionFlags(this.advertisedVersion);
    if (sflags.compressionAllowed) rB(1); // compress flag
    if (sflags.orderedAllowed) {
      const ordered = rB(1);
      if (ordered) {
        const bin = r.readBits(2);
        const bins = [2, 10, 24, 32];
        r.readBits(bins[bin]);
      }
    }

    if (r.error) {
      this._log('unwrap error', r.error);
      return;
    }

    // Sibling (fragmented) packet: a large packet is split into `sibCount` parts
    // (netio_send.c). Each part's payload is a raw byte-chunk of the ORIGINAL
    // wrapped packet (header + wrapper + command), written via bsWriteBitsArray
    // (byte-aligned, no type info even in debug mode). We collect the chunks by
    // sibId and, once all parts arrive, concatenate them in partnum order to
    // reconstruct the original packet bytes and re-process it.
    if (sibCount) {
      r.alignByte();
      // The chunk runs from the aligned payload start to the fragment's true
      // content end (bitLength), NOT wholeLen — wholeLen includes blowfish
      // padding bytes that are not part of the original packet's data.
      const startByte = r.bitPosition >> 3;
      const endByte = (bitLength + 7) >> 3;
      const chunk = buf.subarray(startByte, endByte);
      let asm = this._siblings.get(sibId);
      if (!asm) {
        asm = { count: sibCount, parts: new Array(sibCount), received: 0 };
        this._siblings.set(sibId, asm);
      }
      if (sibPartnum >= 0 && sibPartnum < asm.count && !asm.parts[sibPartnum]) {
        asm.parts[sibPartnum] = Buffer.from(chunk);
        asm.received++;
      }
      if (asm.received === asm.count) {
        this._siblings.delete(sibId);
        const full = Buffer.concat(asm.parts);
        this._log('reassembled sibling packet', { sibId, parts: asm.count, bytes: full.length });
        // The concatenated chunks are the ORIGINAL packet's pre-wrap command
        // payload (netio_send.c splits pak_in->stream before pktWrap). It begins
        // directly with the command bitsPack — no 8-byte header or wrapper. The
        // fragments inherit the original packet's hasDebugInfo; these server
        // fragments are non-typed (hasDebugInfo=0), matching their own wrappers.
        const pr = new BitReader(full, full.length * 8);
        pr._typed = !!hasDebugInfo;
        this._dispatch(pr);
      }
      return;
    }

    // The payload bit-array was byte-aligned by bsWriteBitsArray on send. In
    // typed mode the array is preceded by a BS_BITARRAY tag + length; consume
    // those, then byte-align to the array data (pktAlignBitsArray).
    if (r._typed) {
      r.readBits(BS_DATATYPE_BITS); // BS_BITARRAY tag
      r.readBitsPack(BS_DATALEN_MINBITS); // array bit length
    }
    r.alignByte();

    this._log('recv', { id, sibCount, hasDebugInfo, bitLength });
    // The reader is now positioned at the command payload.
    this._dispatch(r);
  }

  // Typed-aware reads for the command payload (respect the packet's mode).
  _rBP(r, m) { return r.pktReadBitsPack(m); }
  _rB(r, n) { return r.pktReadBits(n); }
  _rBA(r, n) { return r.pktReadBitsArray(n); }
  _rS(r) { return r.pktReadString(); }

  // Dispatch a received, unwrapped packet. Control commands are handled by the
  // handshake state machine; everything else is emitted for the command layer.
  _dispatch(r) {
    const firstCmd = this._rBP(r, 1);

    // The server applies the version we advertised immediately after receiving
    // our connect, so ALL its replies (including the SERVER_ACK sent right after)
    // use that version's framing. At v>=4, control commands are nested under a
    // COMM_CONTROLCOMMAND(0) prefix. Use the advertised version's flag, not our
    // handshake-time link version (which is still 0).
    const controlSeparate = versionFlags(this.advertisedVersion).controlCommandsSeparate;

    if (!this.connected) {
      let controlCmd = firstCmd;
      if (controlSeparate && firstCmd === COMM_CONTROLCOMMAND) {
        controlCmd = this._rBP(r, 1);
      }
      this._handleControl(controlCmd, r);
      return;
    }

    // Connected: control commands may still arrive (disconnect, etc.).
    if (controlSeparate && firstCmd === COMM_CONTROLCOMMAND) {
      const controlCmd = this._rBP(r, 1);
      this._handleControl(controlCmd, r);
      return;
    }

    // Application command. Map back to DBSERVER command id.
    let cmd = firstCmd;
    if (!this.controlCommandsSeparate) {
      cmd = firstCmd - COMM_OLDMAX_CMD + COMM_MAX_CMD;
    }
    // Cookies: the server frames application commands with two 32-bit cookie
    // fields after the command id (it runs cookieEcho). Consume them and track
    // the received cookie so our next outgoing command echoes it (last_cookie_recv).
    if (cmd >= COMM_MAX_CMD && this.cookieSend) {
      const recvCookie = this._rB(r, 32) >>> 0;
      this._rB(r, 32); // echo of our cookie (unused)
      if (recvCookie) this.last_cookie_recv = recvCookie;
    }
    this.emit('command', cmd, r);
  }

  _handleControl(controlCmd, r) {
    switch (controlCmd) {
      case COMMCONTROL_CONNECT_SERVER_ACK: {
        const encrypt = this._rBP(r, 1);
        this._log('SERVER_ACK', { encrypt });
        if (encrypt) {
          const theirPub = this._rBA(r, 512).subarray(0, 64);
          this._negotiateEncryption(theirPub);
        }
        // Reply with CLIENT_ACK.
        this._sendClientAck(encrypt);
        this.encryptPending = !!encrypt;
        break;
      }
      case COMMCONTROL_CONNECT_SERVER_ACK_ACK: {
        this._log('SERVER_ACK_ACK -> connected');
        if (this.encryptPending) {
          this.encrypt_on = true;
        }
        this.connected = true;
        this.applyNetworkVersion(this.advertisedVersion);
        this.emit('connected');
        break;
      }
      case COMMCONTROL_DISCONNECT: {
        this._log('DISCONNECT from peer');
        this.emit('disconnect');
        break;
      }
      case COMMCONTROL_DISCONNECT_ACK:
        break;
      default:
        this._log('unhandled control cmd', controlCmd);
    }
  }

  _negotiateEncryption(theirPublicKey) {
    const { privateKey, publicKey } = dhMakeKeyPair();
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    const secret = dhSharedSecret(privateKey, theirPublicKey);
    this.blowfish = blowfishFromSharedSecret(secret);
    this.decrypt_on = true; // decrypt subsequent inbound packets
  }

  _sendClientAck(encrypt) {
    this.sendControl(COMMCONTROL_CONNECT_CLIENT_ACK, (w) => {
      if (encrypt) {
        this._wBP(w, 1, 1);
        // Generate our key pair if not already (symmetry with server path).
        if (!this.publicKey) {
          const kp = dhMakeKeyPair();
          this.privateKey = kp.privateKey;
          this.publicKey = kp.publicKey;
        }
        this._wBA(w, 512, this.publicKey);
      } else {
        this._wBP(w, 1, 0);
      }
    });
  }

  // --- Connect ---------------------------------------------------------------

  // netConnectEx(): the C client sends COMMCONTROL_CONNECT at network version 0
  // advertising its default version in the body, waits for SERVER_ACK_ACK, and
  // on a handshake-time disconnect retries stepping the advertised version down
  // (5 -> 4 -> ... -> 0). connect() drives that fallback; _attemptConnect runs
  // one handshake over a fresh socket at a fixed advertised version.
  connect(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    const attempt = (version) => {
      this.advertisedVersion = version;
      const remaining = Math.max(1, deadline - Date.now());
      return this._attemptConnect(Math.min(remaining, timeoutMs)).then(
        () => true,
        (err) => {
          // Only the "closed/reset during handshake" family triggers a version
          // step-down; a hard timeout or DNS/connect-refused error is terminal.
          const retryable =
            /closed during handshake|ECONNRESET|handshake/i.test(err.message || '') ||
            err.code === 'ECONNRESET';
          if (retryable && version > 0 && Date.now() < deadline) {
            this._log(`handshake failed at version ${version}; retrying at ${version - 1}`);
            this._resetForRetry();
            return attempt(version - 1);
          }
          throw err;
        },
      );
    };
    return attempt(DEFAULT_NETWORK_VERSION).then(() => undefined);
  }

  // Tear down socket/handshake state between version-fallback attempts.
  _resetForRetry() {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.on('error', () => {});
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
    this.nextID = 0;
    this.idsToAck = [];
    this.encrypt_on = false;
    this.decrypt_on = false;
    this.blowfish = null;
    this.privateKey = null;
    this.publicKey = null;
    this.encryptPending = false;
    this._rx = Buffer.alloc(0);
    this._siblings = new Map();
    this.applyNetworkVersion(0);
    // Drop the previous attempt's one-shot 'connected' resolver so it can't
    // fire against the new attempt.
    this.removeAllListeners('connected');
  }

  _attemptConnect(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        this.socket?.destroy();
        done(new Error('Connection timeout'));
      }, timeoutMs);

      this.once('connected', () => done());

      this.socket = net.createConnection({ host: this.host, port: this.port });
      this.socket.setNoDelay(true); // mirror C sockSetDelay(link->socket, 0)
      this.socket.on('connect', () => {
        this._log(`tcp connected, sending COMMCONTROL_CONNECT (advertise v${this.advertisedVersion})`);
        // The connect packet itself is framed at version 0.
        this.applyNetworkVersion(0);
        const connectId = (Math.random() * 0x7fffffff) >>> 0;
        this.sendControl(COMMCONTROL_CONNECT, (w) => {
          this._wBP(w, 1, connectId);
          this._wBP(w, 1, this.advertisedVersion);
        });
        // netConnectEx(): immediately after sending the connect, the client
        // switches to the advertised version, so the CLIENT_ACK and everything
        // after is framed at that version (the server did the same on receipt).
        this.applyNetworkVersion(this.advertisedVersion);
      });
      this.socket.on('data', (d) => this._onData(d));
      this.socket.on('error', (e) => {
        // Reject the connect promise if still pending; otherwise surface as an
        // event so a post-connect ECONNRESET doesn't crash the process.
        this._log('socket error', e.code || e.message);
        if (!settled) done(e);
        else this.emit('error', e);
      });
      this.socket.on('close', () => {
        if (!this.connected) done(new Error('Connection closed during handshake'));
        this.emit('close');
      });
      // Make sure 'error' always has a listener so Node never throws.
      this.on('error', () => {});
    });
  }

  disconnect() {
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      this.connected = false;
      sock.on('error', () => {}); // swallow errors during teardown
      try {
        if (sock.writable) {
          try {
            this.connected = true; // momentarily, so sendControl frames correctly
            this.sendControlOn(sock, COMMCONTROL_DISCONNECT);
          } catch {
            /* ignore */
          } finally {
            this.connected = false;
          }
        }
      } catch {
        /* ignore */
      }
      sock.end();
      sock.destroy();
    }
  }

  // Send a control command on an explicit socket (used during teardown).
  sendControlOn(sock, controlcmd) {
    const w = new BitWriter();
    this._writeControlCmd(w, controlcmd);
    const wrapCmd = controlcmd === COMMCONTROL_CONNECT ? COMM_CONNECT : COMM_CONTROLCOMMAND;
    const frame = this._frame(w, wrapCmd);
    sock.write(frame);
  }
}
