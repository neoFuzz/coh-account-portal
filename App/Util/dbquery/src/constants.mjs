// Protocol constants, mirrored from the C sources.
//
//   Common/comm_backend.h               - DB protocol version, ports, DBCLIENT_* enum
//   libs/.../net_structdefs.h           - COMM_* and COMMCONTROL_* command enums
//   libs/.../net_version.c              - network version flags

// --- Ports / versions --------------------------------------------------------

// Common/comm_backend.h: DEFAULT_DB_PORT (dbserver listens for mapservers)
export const DEFAULT_DB_PORT = 6997;

// Common/comm_backend.h: DBSERVER_PROTOCOL_VERSION
export const DBSERVER_PROTOCOL_VERSION = 20110503;

// libs/.../net_version.c: MAX/DEFAULT_NETWORK_VERSION
export const DEFAULT_NETWORK_VERSION = 5;

// --- Base command channel (net_structdefs.h) ---------------------------------

export const COMM_CONTROLCOMMAND = 0; // network control sub-channel
export const COMM_CONNECT = 1;        // connect packet, out here for backwards compat
export const COMM_MAX_CMD = 2;        // client commands start here (version >= 4)
export const COMM_OLDMAX_CMD = 7;     // client commands started here (version 0-3)

// Low-level control sub-channel commands (net_structdefs.h: CommControlCommand)
export const COMMCONTROL_IDLE = 0;
export const COMMCONTROL_CONNECT = 1;
export const COMMCONTROL_CONNECT_SERVER_ACK = 2;
export const COMMCONTROL_CONNECT_CLIENT_ACK = 3;
export const COMMCONTROL_CONNECT_SERVER_ACK_ACK = 4;
export const COMMCONTROL_DISCONNECT = 5;
export const COMMCONTROL_DISCONNECT_ACK = 6;
export const COMMCONTROL_BUFFER_RESIZE = 7;

// --- DBCLIENT commands (Common/comm_backend.h) -------------------------------
// enum starts at COMM_MAX_CMD (=2) and counts up.
export const DBCLIENT_INITIAL_CONNECT = 2; // COMM_MAX_CMD
export const DBCLIENT_CONTAINER_INFO = 6;
export const DBCLIENT_DISCONNECT = 7;
export const DBCLIENT_REQ_CONTAINERS = 8;
export const DBCLIENT_SET_CONTAINERS = 9;
export const DBCLIENT_REQ_CONTAINER_STATUS = 10;
export const DBCLIENT_CONTAINER_FIND_BY_ELEMENT = 22;
export const DBCLIENT_SHUTDOWN = 23;
export const DBCLIENT_DISCONNECT_MAPSERVER = 33;

// --- DBSERVER responses (Common/comm_backend.h) ------------------------------
// enum starts at COMM_MAX_CMD (=2) and counts up.
export const DBSERVER_TIMEOFFSET = 2;
export const DBSERVER_CONNECT_DENIED = 3;
export const DBSERVER_CONTAINERS = 4;
export const DBSERVER_CONTAINER_INFO = 5;
export const DBSERVER_DISCONNECT_ACK = 6;
export const DBSERVER_CONTAINER_STATUS = 7;
export const DBSERVER_CONTAINER_ACK = 8;
export const DBSERVER_CONTAINER_ID = 16;

// --- Container list IDs (Common/container enums, per DBQuery README) ----------
export const CONTAINER_ENTS = 3;        // characters
export const CONTAINER_SUPERGROUPS = 4;
export const CONTAINER_TEAMS = 5;
export const CONTAINER_TASKFORCES = 6;
export const CONTAINER_LEAGUES = 7;

// --- Container commands (Common/comm_backend.h: ContainerCmd enum) -----------
// The enum interleaves command and error codes; exact values matter on the wire.
//   DONT_LOCK=0, (ERR_DOESNT_EXIST=1, ERR_ALREADY_LOCKED=2), UNLOCK=3, LOCK=4,
//   DELETE=5, CREATE=6, UNLOCK_NOMODIFY=7, LOCK_AND_LOAD=8, TEMPLOAD=9,
//   (ERR_NOT_LOCKED=10, ERR_CANT_COMPLETE=11, ERR_CANT_COMPLETE_SERIOUS=12),
//   LOAD_ALL=13, CREATE_MODIFY=14, REFLECT=15, TEMPLOAD_OFFLINE=16
export const CONTAINER_CMD_TEMPLOAD = 9;
export const CONTAINER_CMD_CREATE = 6;
export const CONTAINER_CMD_TEMPLOAD_OFFLINE = 16;

// Container error codes (dbcontainer.h)
export const CONTAINER_ERR_DOESNT_EXIST = 1;
export const CONTAINER_ERR_ALREADY_LOCKED = 2;

// Diffie-Hellman parameters used for the optional Blowfish key exchange.
// crypt.cpp: "P=143957385117416095198798092915178010143, G=2"
export const DH_P = 143957385117416095198798092915178010143n;
export const DH_G = 2n;
// The wire carries fixed-size 512-bit (64-byte) public keys.
export const DH_KEY_BYTES = 64;
