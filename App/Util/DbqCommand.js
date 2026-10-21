const path = require('path');

/**
 * Builds the command used to invoke the bundled Node.js DBQuery port
 * (App/Util/dbquery), which replaces the legacy dbquery.exe binary.
 *
 * The port is an ESM CLI run via `node <cli.mjs>`. It talks the native
 * NetLink protocol directly to the CoH DBServer, so the only configuration
 * required is the DBServer host (process.env.DBSERVER).
 *
 * Backwards compatibility: if process.env.DBQUERY is set to a custom command
 * (for example, a legacy dbquery.exe invocation), that value is used verbatim
 * instead. This lets existing deployments keep their old configuration while
 * new/default installs use the node port with no external binary.
 *
 * @class DbqCommand
 */
class DbqCommand {
    /** Absolute path to the bundled node DBQuery CLI entry point. */
    static get cliPath() {
        return path.join(__dirname, 'dbquery', 'src', 'cli.mjs');
    }

    /**
     * Returns the base command (everything up to, but not including, the
     * subcommand) used to run a DBQuery operation.
     *
     * @returns {string} The base command, e.g.
     *   `node "E:\...\cli.mjs" -db 127.0.0.1`
     */
    static base() {
        // Honour an explicit override (e.g. a legacy dbquery.exe command).
        const override = process.env.DBQUERY;
        if (override && override.trim().length > 0) {
            return override;
        }

        const host = process.env.DBSERVER || 'localhost';
        return `node "${this.cliPath}" -db ${host} -silent`;
    }

    /**
     * Builds a full DBQuery command by appending the given arguments to the
     * base command.
     *
     * @param {string} args - Arguments/subcommand to append (already escaped).
     * @returns {string} The full command string.
     */
    static build(args) {
        return `${this.base()} ${args}`;
    }
}

module.exports = DbqCommand;
