#!/usr/bin/env node
// DBQuery CLI, mirroring the argument surface of
//   MapServer/src/svr/dbquery_init.c  (parseArgs1 / parseArgs2)
//   MapServer/src/dbcomm/dbquery.c    (dbQuery / dbQueryGetCharacter / ...)
//
// Supported:
//   -db <server>                      target DbServer (default localhost)
//   -tcp <port> | -port <port>        override port (default 6997)
//   -cookie <n>                       connection cookie
//   -timeout <ms>                     command timeout
//   -silent                           suppress informational output
//   -noencrypt                        refuse link encryption
//   -getcharacter <dbid> [newauth]    export a character container
//   -putcharacter [file]              import a character container (stdin if no file)
//   -dbquery <subcmd ...>             raw query:
//        -get <list_id> <id|name>
//        -set <list_id> <id> [file]
//        -find <list_id> <element> <value>
//        -shutdown <message>
//     (no subcmd) prints container info

import fs from 'node:fs';
import { DBQueryClient } from './command.mjs';
import { DEFAULT_DB_PORT, CONTAINER_ENTS } from './constants.mjs';

function parseGlobal(args) {
  const opts = {
    host: 'localhost',
    port: DEFAULT_DB_PORT,
    cookie: 0,
    timeout: 100000000,
    silent: false,
    encrypt: true,
    debug: !!process.env.DBQUERY_DEBUG,
  };
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-db' && args[i + 1] !== undefined) opts.host = args[++i];
    else if ((a === '-tcp' || a === '-port') && args[i + 1] !== undefined) opts.port = parseInt(args[++i], 10);
    else if (a === '-cookie' && args[i + 1] !== undefined) opts.cookie = parseInt(args[++i], 10);
    else if (a === '-timeout' && args[i + 1] !== undefined) opts.timeout = parseInt(args[++i], 10);
    else if (a === '-silent') opts.silent = true;
    else if (a === '-noencrypt') opts.encrypt = false;
    else if (a === '-debug') opts.debug = true;
    else rest.push(a);
  }
  return { opts, rest };
}

function info(opts, ...a) {
  if (!opts.silent) console.error(...a);
}

// dbQueryGetFilter(): lines that must not be copied for a character export.
const GET_FILTER_PREFIXES = [
  'supergroupsid ', 'teamupsid ', 'taskforcesid ', 'Friends[', 'BuddyDbId',
  'BuddyType', 'Ents2[0].LevelingPactsId', 'Ents2[0].LeagueId',
];
function getFilter(line) {
  for (const p of GET_FILTER_PREFIXES) {
    if (line.toLowerCase().startsWith(p.toLowerCase())) return true;
  }
  if (/AssignedDbId /i.test(line)) return true;
  return false;
}

// meetsPutFilter(): lines stripped on import.
const PUT_FILTER_PREFIXES = ['NumBonusPowerSets', 'NumBonusPowers'];
function meetsPutFilter(line) {
  return PUT_FILTER_PREFIXES.some((p) => line.toLowerCase().startsWith(p.toLowerCase()));
}

async function withClient(opts, fn) {
  const client = new DBQueryClient(opts);
  try {
    await client.connect(15000);
    return await fn(client);
  } finally {
    client.disconnect();
  }
}

// -getcharacter <dbid> [newauth]
async function getCharacter(opts, dbIdArg, newAuth) {
  return withClient(opts, async (client) => {
    const dbid = await client.resolveContainerId(CONTAINER_ENTS, dbIdArg, opts.timeout);
    const { containers } = await client.getContainer(CONTAINER_ENTS, dbid, opts.timeout);
    const ci = containers[0];
    if (!ci || ci.data == null) {
      info(opts, `container ${dbid} doesnt exist`);
      return 1;
    }
    console.log(`//containerid ${dbid}`);
    const lines = ci.data.split(/\r?\n/);
    for (const s of lines) {
      if (s === '') continue;
      const filtered = getFilter(s);
      if (newAuth && /^AuthName/i.test(s)) {
        console.log(`AuthName "${newAuth}"`);
      } else if (/^MapId/i.test(s)) {
        console.log('MapId 0');
      } else if (/^FriendCount /i.test(s)) {
        console.log('FriendCount 0');
      } else {
        console.log(`${filtered ? '// ' : ''}${s}`);
      }
    }
    return 0;
  });
}

// -putcharacter [file]
async function putCharacter(opts, filename) {
  let data = filename ? fs.readFileSync(filename, 'latin1') : fs.readFileSync(0, 'latin1');
  // Strip \r, drop put-filtered lines.
  data = data
    .split(/\r?\n/)
    .filter((line) => !meetsPutFilter(line))
    .join('\n');
  return withClient(opts, async (client) => {
    await client.setContainer(CONTAINER_ENTS, -1, data, opts.timeout);
    return 0;
  });
}

// -dbquery <subcmd ...>
async function dbquery(opts, sub) {
  return withClient(opts, async (client) => {
    for (let i = 0; i < sub.length; i++) {
      const a = sub[i];
      if (a === '-get' && sub.length - i >= 3) {
        const listId = parseInt(sub[i + 1], 10);
        const cid = await client.resolveContainerId(listId, sub[i + 2], opts.timeout);
        const { containers } = await client.getContainer(listId, cid, opts.timeout);
        for (const ci of containers) {
          if (ci.data == null) {
            if (ci.errorCode === 1) console.log(`container ${ci.id} doesnt exist`);
            else if (ci.errorCode === 2) console.log(`container ${ci.id} is already locked`);
          } else {
            console.log(ci.data);
          }
        }
        return 0;
      }
      if (a === '-set' && sub.length - i >= 3) {
        const listId = parseInt(sub[i + 1], 10);
        const cid = parseInt(sub[i + 2], 10);
        const file = sub[i + 3];
        const data = file ? fs.readFileSync(file, 'latin1') : fs.readFileSync(0, 'latin1');
        await client.setContainer(listId, cid, data.replace(/\r/g, ''), opts.timeout);
        return 0;
      }
      if (a === '-find' && sub.length - i >= 4) {
        const listId = parseInt(sub[i + 1], 10);
        const element = sub[i + 2];
        const value = sub[i + 3];
        const cid = await client.findByElement(listId, element, value, opts.timeout);
        console.log(`\ncontainer_id = ${cid}`);
        return 0;
      }
      if (a === '-shutdown' && sub.length - i >= 2) {
        await client.shutdown(sub[i + 1]);
        return 0;
      }
    }
    // No recognised subcommand: print container info + usage (like C).
    const lines = await client.containerInfo(opts.timeout);
    console.log(
      ['', '-get <list id> <container id>', '-set <list id> <container id> [file] | < file',
        '-find <list_id> <element> <value>', '-shutdown <shutdown message>', ''].join('\n'),
    );
    for (const l of lines) console.log(l);
    return 0;
  });
}

function usage() {
  console.error(
    'Usage: dbquery -db <server> [options] <command>\n' +
      '  -getcharacter <dbid> [newauthname]\n' +
      '  -putcharacter [filename]\n' +
      '  -dbquery -get <list_id> <id|name>\n' +
      '  -dbquery -set <list_id> <id> [file]\n' +
      '  -dbquery -find <list_id> <element> <value>\n' +
      '  -dbquery -shutdown <message>\n' +
      '  options: -tcp/-port <n> -cookie <n> -timeout <ms> -silent -noencrypt -debug',
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const { opts, rest } = parseGlobal(argv);

  // Find the command verb among the remaining args.
  const idx = rest.findIndex((a) => ['-getcharacter', '-putcharacter', '-dbquery'].includes(a));
  if (idx === -1) {
    usage();
    process.exit(1);
  }

  const verb = rest[idx];
  const after = rest.slice(idx + 1);

  let code = 1;
  try {
    if (verb === '-getcharacter') {
      if (after.length < 1) {
        console.error('Expected: -getcharacter DBID [newauthname]');
        process.exit(2);
      }
      code = await getCharacter(opts, after[0], after[1]);
    } else if (verb === '-putcharacter') {
      code = await putCharacter(opts, after[0]);
    } else if (verb === '-dbquery') {
      code = await dbquery(opts, after);
    }
  } catch (err) {
    console.error(`Failed to connect to DbServer: ${err.message}`);
    code = 1;
  }
  process.exit(code);
}

main();
