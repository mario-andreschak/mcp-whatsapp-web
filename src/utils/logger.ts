import { pino } from 'pino';
import pretty from 'pino-pretty';
import fs from 'fs';
import path from 'path';
import util from 'util';
import { userDataRoot } from './data-paths.js';

// stdio MCP servers must never write logs to stdout (it would corrupt the
// JSON-RPC stream), but stderr is safe and is surfaced by most MCP clients.
// We therefore log to two sinks:
//   - the log file (see logFilePath) : everything at LOG_LEVEL (default: info)
//   - stderr                         : LOG_STDERR_LEVEL and above (default: warn)
//
// Programs often start MCP servers in a folder nobody may write to (Claude
// Desktop uses C:\Windows\System32 on Windows and / on macOS). The log file
// therefore lives in the fixed per-user folder, and trouble with it never
// stops the server: logging simply carries on in stderr.

const VALID_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const levelOrDefault = (value: string | undefined, fallback: string): string =>
  value && VALID_LEVELS.includes(value) ? value : fallback;

/** LOG_FILE when set, otherwise logs/mcp-whatsapp.log in the fixed per-user folder. */
export function logFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.LOG_FILE?.trim();
  return configured ? path.resolve(configured) : path.join(userDataRoot({ env }), 'logs', 'mcp-whatsapp.log');
}

function writeToStderr(message: string): void {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // Nowhere left to report it.
  }
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Opens the log file for appending. When that is not possible, says so once and returns
 * undefined, so the caller logs to stderr only. Each line is written straight away; the first
 * failed write is reported once and ends file logging. No error from the file ever reaches the
 * code that logged, and none is left to surface later as an uncaught error.
 */
export function openLogFile(file: string, warn: (message: string) => void = writeToStderr): pino.DestinationStream | undefined {
  let fd: number;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, 'a');
  } catch (error) {
    warn(`Could not open the log file ${file} (${reason(error)}). Logging continues on stderr only; LOG_FILE chooses another file.`);
    return undefined;
  }
  let usable = true;
  return {
    write(line: string): void {
      if (!usable) return;
      try {
        fs.writeSync(fd, line);
      } catch (error) {
        usable = false;
        try {
          fs.closeSync(fd);
        } catch {
          // Already unusable.
        }
        warn(`Stopped writing the log file ${file} (${reason(error)}). Logging continues on stderr only.`);
      }
    },
  };
}

export interface LoggerOptions {
  /** Log file. Leave it out to log to stderr only. */
  file?: string;
  /** Lowest level written to the log file (default: info). */
  level?: string;
  /** Lowest level written to stderr (default: warn). */
  stderrLevel?: string;
  /** Where the readable lines go: stderr unless a test passes its own stream. */
  stderr?: number | NodeJS.WritableStream;
  /** Reports trouble with the log file. */
  warn?: (message: string) => void;
}

export function createLogger(options: LoggerOptions = {}): pino.Logger {
  const streams: pino.StreamEntry[] = [];
  const file = options.file ? openLogFile(options.file, options.warn) : undefined;
  if (file) {
    streams.push({ level: levelOrDefault(options.level, 'info') as pino.Level, stream: file });
  }
  streams.push({
    level: levelOrDefault(options.stderrLevel, 'warn') as pino.Level,
    stream: pretty({
      destination: options.stderr ?? 2, // stderr
      colorize: false,
      translateTime: 'SYS:standard',
      ignore: 'pid,hostname',
    }),
  });

  return pino(
    {
      // The logger level must be the lowest of all stream levels,
      // otherwise streams with a lower threshold never receive anything.
      level: 'trace',
      hooks: {
        // The codebase logs console-style: log.error('Something failed:', error).
        // Vanilla pino would silently DROP every argument after the first, losing
        // the actual error message and stack. Merge all arguments into the log
        // line instead (util.format renders Error objects with their stack).
        logMethod(inputArgs, method) {
          if (inputArgs.length >= 2) {
            return method.call(this, util.format(...inputArgs));
          }
          return method.apply(this, inputArgs);
        },
      },
    },
    pino.multistream(streams),
  );
}

const logFile = logFilePath();

export const log = createLogger({
  file: logFile,
  level: process.env.LOG_LEVEL,
  stderrLevel: process.env.LOG_STDERR_LEVEL,
});

// Add a method to retrieve logs (useful for debugging)
export const getLogs = (): string => {
  try {
    return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  } catch {
    return '';
  }
};
