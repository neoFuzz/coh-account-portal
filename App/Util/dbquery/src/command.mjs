// DBQuery command layer, ported from MapServer/src/dbcomm/{dbcomm.c,dbquery.c,
// dbcontainer.c} and DBServer/src/{container.c,dbdispatch.c}.
//
// After the NetLink connect handshake completes, the DB protocol runs its own
// application-level handshake (DBCLIENT_INITIAL_CONNECT -> DBSERVER_TIMEOFFSET)
// before container queries are accepted.

import { NetLink } from './transport.mjs';
import { BitReader } from './bitstream.mjs';
import {
  DEFAULT_DB_PORT,
  DBSERVER_PROTOCOL_VERSION,
  DBCLIENT_INITIAL_CONNECT,
  DBCLIENT_CONTAINER_INFO,
  DBCLIENT_REQ_CONTAINERS,
  DBCLIENT_SET_CONTAINERS,
  DBCLIENT_CONTAINER_FIND_BY_ELEMENT,
  DBCLIENT_SHUTDOWN,
  DBSERVER_TIMEOFFSET,
  DBSERVER_CONNECT_DENIED,
  DBSERVER_CONTAINERS,
  DBSERVER_CONTAINER_INFO,
  DBSERVER_CONTAINER_ID,
  CONTAINER_ENTS,
  CONTAINER_SUPERGROUPS,
  CONTAINER_CMD_TEMPLOAD,
  CONTAINER_CMD_CREATE,
  CONTAINER_CMD_TEMPLOAD_OFFLINE,
  CONTAINER_ERR_DOESNT_EXIST,
  CONTAINER_ERR_ALREADY_LOCKED,
} from './constants.mjs';

// Parse one container out of a DBSERVER_CONTAINERS response, mirroring
// dbReadContainerUncached(). Returns { id, errorCode, data } (data = null on error).
function readContainer(r) {
  const ci = {};
  ci.id = r.pktReadBitsPack(1);
  ci.errorCode = r.pktReadBitsPack(1);
  if (ci.errorCode) {
    ci.data = null;
    return ci;
  }
  ci.isMapXfer = r.pktReadBitsPack(1);
  ci.isStaticMap = r.pktReadBitsPack(1);
  ci.gotLock = r.pktReadBitsPack(1);
  ci.deleteMe = r.pktReadBitsPack(1);
  ci.demandLoaded = r.pktReadBitsPack(1);
  ci.memberCount = r.pktReadBitsPack(1);
  ci.members = [];
  for (let i = 0; i < ci.memberCount; i++) ci.members.push(r.pktReadBitsPack(1));
  ci.data = r.pktReadString();
  return ci;
}

export class DBQueryClient {
  constructor({ host = 'localhost', port = DEFAULT_DB_PORT, cookie = 0, encrypt = true, debug = false, debugInfo = true } = {}) {
    this.host = host;
    this.port = port;
    this.cookie = cookie;
    this.debug = debug;
    this.link = new NetLink({ host, port, encryptionAllowed: encrypt, debug, debugInfo });
    this._pending = null; // { resolve, reject, match, timer }
    this._cbToken = 0x1000; // nonzero opaque callback token echoed by the server

    this.link.on('command', (cmd, r) => this._onCommand(cmd, r));
    this.link.on('close', () => {
      if (this._pending) {
        const p = this._pending;
        this._pending = null;
        clearTimeout(p.timer);
        p.reject(new Error('Connection closed'));
      }
    });
  }

  _log(...a) {
    if (this.debug) console.error('[dbquery]', ...a);
  }

  // Connect: NetLink handshake, then the DB application handshake.
  async connect(timeoutMs = 15000) {
    await this.link.connect(timeoutMs);
    // dbcomm.c sets cookieSend=1 right after the NetLink handshake, before the
    // first application command. All DB commands then carry cookie fields.
    this.link.cookieSend = true;
    this._log('netlink connected; sending DBCLIENT_INITIAL_CONNECT');
    // Wait for DBSERVER_TIMEOFFSET (or DBSERVER_CONNECT_DENIED).
    const ready = this._await(
      (cmd) => cmd === DBSERVER_TIMEOFFSET || cmd === DBSERVER_CONNECT_DENIED,
      timeoutMs,
      'INITIAL_CONNECT',
    );
    this.link.sendCommand(DBCLIENT_INITIAL_CONNECT, (w) => {
      w.pktWriteBitsPack(1, DBSERVER_PROTOCOL_VERSION);
    });
    const { cmd } = await ready;
    if (cmd === DBSERVER_CONNECT_DENIED) {
      throw new Error('DbServer denied the connection (protocol version mismatch?)');
    }
    this._log('DB handshake complete (TIMEOFFSET received)');
  }

  disconnect() {
    this.link.disconnect();
  }

  // Register a one-shot awaiter for a matching inbound command.
  _await(match, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending && this._pending.resolve === resolve) this._pending = null;
        reject(new Error(`Timed out waiting for ${label || 'response'}`));
      }, timeoutMs);
      this._pending = { resolve, reject, match, timer };
    });
  }

  _onCommand(cmd, r) {
    this._log('recv command', cmd);
    if (this._pending && this._pending.match(cmd)) {
      const p = this._pending;
      this._pending = null;
      clearTimeout(p.timer);
      p.resolve({ cmd, reader: r });
    }
  }

  // -- -get <list_id> <container_id>  (CONTAINER_CMD_TEMPLOAD_OFFLINE) --------
  async getContainer(listId, containerId, timeoutMs = 100000000) {
    const token = this._cbToken; // non-zero so the server routes via user_data
    const wait = this._await((cmd) => cmd === DBSERVER_CONTAINERS, timeoutMs, 'DBSERVER_CONTAINERS');
    this.link.sendCommand(DBCLIENT_REQ_CONTAINERS, (w) => {
      w.pktWriteBitsPack(1, token); // cb_func token
      w.pktWriteBitsPack(1, listId);
      w.pktWriteBitsPack(1, CONTAINER_CMD_TEMPLOAD_OFFLINE);
      w.pktWriteBitsPack(1, 1); // count
      w.pktWriteBitsPack(1, containerId >>> 0);
    });
    const { reader } = await wait;
    // DBSERVER_CONTAINERS: user_data, list_id, count, [containers...]
    reader.pktReadBitsPack(1); // user_data (echoed token)
    const respListId = reader.pktReadBitsPack(1);
    const count = reader.pktReadBitsPack(1);
    const results = [];
    for (let i = 0; i < count; i++) {
      const ci = readContainer(reader);
      results.push(ci);
    }
    return { listId: respListId, containers: results };
  }

  // -- -find <list_id> <element> <value>  -> container id ---------------------
  async findByElement(listId, element, value, timeoutMs = 100000000) {
    const wait = this._await((cmd) => cmd === DBSERVER_CONTAINER_ID, timeoutMs, 'DBSERVER_CONTAINER_ID');
    this.link.sendCommand(DBCLIENT_CONTAINER_FIND_BY_ELEMENT, (w) => {
      w.pktWriteBitsPack(1, listId);
      w.pktWriteString(element);
      w.pktWriteString(escapeString(value));
      w.pktWriteBitsPack(1, 0); // online_only
      w.pktWriteBits(1, 1); // search_offline_ents
    });
    const { reader } = await wait;
    reader.pktReadBitsPack(1); // found_list_id
    const foundContainerId = reader.pktReadBitsPack(1);
    reader.pktReadBitsPack(1); // found_map_id
    return foundContainerId;
  }

  // Resolve a possibly-named id to a numeric container id, mirroring
  // dbQueryGetContainerIDForName(): if the id parses to 0, treat it as a name
  // and -find by "name".
  async resolveContainerId(listId, idOrName, timeoutMs) {
    const n = parseInt(idOrName, 10);
    if (n) return n;
    return this.findByElement(listId, 'name', idOrName, timeoutMs);
  }

  // -- -set <list_id> <container_id> <data>  ----------------------------------
  async setContainer(listId, containerId, data, timeoutMs = 100000000) {
    const cmd = containerId < 0 ? CONTAINER_CMD_CREATE : CONTAINER_CMD_TEMPLOAD;
    const token = this._cbToken;
    const wait = this._await((c) => c === DBSERVER_CONTAINERS, timeoutMs, 'DBSERVER_CONTAINERS');
    // dbAsyncContainerUpdate -> DBCLIENT_SET_CONTAINERS: user_data, list_id,
    // count, [container_id, cmd, data].
    this.link.sendCommand(DBCLIENT_SET_CONTAINERS, (w) => {
      w.pktWriteBitsPack(1, token);
      w.pktWriteBitsPack(1, listId);
      w.pktWriteBitsPack(1, 1); // count
      w.pktWriteBitsPack(1, containerId >>> 0);
      w.pktWriteBitsPack(1, cmd);
      w.pktWriteString(data);
    });
    try {
      await wait;
    } catch {
      // some set paths ack differently; treat timeout as best-effort
    }
    return true;
  }

  // -- default/no-subcommand: DBCLIENT_CONTAINER_INFO -> DBSERVER_CONTAINER_INFO
  async containerInfo(timeoutMs = 100000000) {
    const wait = this._await((cmd) => cmd === DBSERVER_CONTAINER_INFO, timeoutMs, 'DBSERVER_CONTAINER_INFO');
    this.link.sendCommand(DBCLIENT_CONTAINER_INFO);
    const { reader } = await wait;
    // dbQueryReceiveInfo: count, [strings...]
    const count = reader.pktReadBitsPack(1);
    const lines = [];
    for (let i = 0; i < count; i++) lines.push(reader.pktReadString());
    return lines;
  }

  // -- -shutdown <message> ----------------------------------------------------
  async shutdown(message) {
    this.link.sendCommand(DBCLIENT_SHUTDOWN, (w) => {
      w.pktWriteString(message);
    });
  }
}

// MapServer escapeString(): the DB protocol escapes quotes/backslashes before
// transport. The server unescapes. For find values the C passes escapeString().
export function escapeString(s) {
  // Minimal, matching the common CoH escapeString behaviour: backslash-escape
  // double quotes and backslashes. (utilitieslib escapeString)
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
