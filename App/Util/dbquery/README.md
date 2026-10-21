# DBQuery (Node.js)

A faithful Node.js port of the City of Heroes / Ouroboros **DBQuery** utility
(`MapServer/src/svr/dbquery_init.c` + `MapServer/src/dbcomm/dbquery.c`). It speaks
the native **NetLink** binary protocol to a `DBServer`, implementing the full
transport the C client uses — not a simplified approximation.

## What it implements

- **BitStream** codec (`src/bitstream.mjs`) — LSB-first bit packing matching
  `bsWriteBits` / `bsWriteBitsPack` / `bsReadBitsPack` and the NUL-terminated
  string format from `BitStream.c`.
- **Crypto** (`src/crypto.mjs`):
  - Adler-32 checksum (matches `cryptAdler32`).
  - Blowfish, ported from `blowfish.c`, operating on little-endian 32-bit words
    exactly like the C `need_swap = 0` path.
  - Diffie-Hellman key agreement over `P = 143957385117416095198798092915178010143`,
    `G = 2` (the parameters baked into `crypt.cpp`), with the MD5-of-shared-secret
    Blowfish keying used by the connect handshake.
- **NetLink transport** (`src/transport.mjs`):
  - 8-byte header (`bitLength` LE, Adler-32 LE), `blowfishPad` framing.
  - Packet wrap/unwrap: `hasDebugInfo`, 32-bit packet id, sibling count,
    piggy-backed acks, and version-5 compress/ordered flags.
  - The full connect handshake (`COMMCONTROL_CONNECT` →
    `CONNECT_SERVER_ACK` → `CONNECT_CLIENT_ACK` → `CONNECT_SERVER_ACK_ACK`),
    including optional Blowfish encryption negotiation.
- **DBQuery command layer** (`src/command.mjs`): the DB application handshake
  (`DBCLIENT_INITIAL_CONNECT` → `DBSERVER_TIMEOFFSET`) followed by
  `REQ_CONTAINERS`, `CONTAINER_FIND_BY_ELEMENT`, `SET_CONTAINERS`,
  `CONTAINER_INFO`, and `SHUTDOWN`.
- **CLI** (`src/cli.mjs`) mirroring the C argument surface.

## Requirements

- Node.js >= 18. No external dependencies.

## Usage

```bash
# Export a character container (by db id or name)
node src/cli.mjs -db localhost -getcharacter 12345
node src/cli.mjs -db localhost -getcharacter "Hero Name"

# Import a character (stdin or file)
node src/cli.mjs -db localhost -putcharacter character_backup.txt

# Raw queries
node src/cli.mjs -db localhost -dbquery -get 3 12345
node src/cli.mjs -db localhost -dbquery -find 3 name "Hero Name"
node src/cli.mjs -db localhost -dbquery -set 3 12345 data.txt
node src/cli.mjs -db localhost -dbquery -shutdown "Going down for maintenance"

# No subcommand prints container info
node src/cli.mjs -db localhost -dbquery
```

Options: `-tcp`/`-port <n>` (default 6997), `-cookie <n>`, `-timeout <ms>`,
`-silent`, `-noencrypt`, `-debug`.

### Container list IDs

| id | list |
|----|------|
| 3  | Characters (ENTS) |
| 4  | Supergroups |
| 5  | Teams |
| 6  | Task Forces |
| 7  | Leagues |

## Library API

```javascript
import { DBQueryClient } from './src/index.mjs';

const client = new DBQueryClient({ host: 'localhost', port: 6997 });
await client.connect();
const { containers } = await client.getContainer(3, 12345);
console.log(containers[0].data);
client.disconnect();
```

## Tests

```bash
node --test
```

The suite verifies the bit codec round-trips, Adler-32 against a known vector,
Blowfish against the standard zero-key vector (little-endian word form), the DH
agreement, the negotiated-Blowfish-key match, and a full connect-handshake +
`REQ_CONTAINERS` round-trip against a mock DBServer on loopback.

## Verification notes

The cryptographic and bit-level primitives are checked byte-for-byte against the
C sources and standard test vectors. The end-to-end handshake and container
round-trip are validated against a mock server built from the same protocol
spec. Byte-level interop with a live C `DBServer` was not exercised in this
environment (no server available); it relies on the verified primitives and the
protocol layout taken directly from the C sources.
