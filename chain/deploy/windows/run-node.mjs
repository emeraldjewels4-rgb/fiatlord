/**
 * Entry point for the Windows scheduled task.
 *
 *   node run-node.mjs <log-file> <log-level> <cli args...>
 *
 * Task Scheduler can only start a program with fixed arguments and no
 * environment, and it only stops the process it started (not children). So this
 * runs the CLI in the same process instead of spawning a child: stopping the
 * task stops the node itself, and the chain never needs an environment block.
 * Output is appended to one log file, rotated to `.1` at 10 MiB per start.
 *
 * Example:
 *   node run-node.mjs C:\ProgramData\loveriver-entangle\logs\node.log info node --config C:\ProgramData\loveriver-entangle\chain.config.json
 */
import { mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

const [logPath, logLevel, ...cliArgs] = process.argv.slice(2);
if (!logPath || !logLevel) {
  process.stderr.write("usage: node run-node.mjs <log-file> <log-level> <cli args...>\n");
  process.exit(2);
}

mkdirSync(dirname(logPath), { recursive: true });
try {
  if (statSync(logPath).size > 10 * 1024 * 1024) {
    renameSync(logPath, `${logPath}.1`);
  }
} catch {
  // No log yet, or it could not be rotated; appending is still fine.
}

const logFd = openSync(logPath, "a");

/** Mirror stdout/stderr into the log, synchronously, so a hard stop keeps it. */
function tee(original) {
  return function (chunk, encoding, callback) {
    try {
      if (typeof chunk === "string") {
        writeSync(logFd, chunk, null, typeof encoding === "string" ? encoding : "utf8");
      } else {
        writeSync(logFd, chunk);
      }
    } catch {
      // Logging must never take the node down.
    }
    return original(chunk, encoding, callback);
  };
}

process.stdout.write = tee(process.stdout.write.bind(process.stdout));
process.stderr.write = tee(process.stderr.write.bind(process.stderr));

process.env.CHAIN_LOG_LEVEL = logLevel;
process.argv = [process.argv[0], process.argv[1], ...cliArgs];

try {
  await import(new URL("../../src/cli.ts", import.meta.url).href);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
