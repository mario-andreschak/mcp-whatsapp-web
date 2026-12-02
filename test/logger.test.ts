import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createLogger, logFilePath, openLogFile } from '../src/utils/logger.js';
import { userDataRoot } from '../src/utils/data-paths.js';

const directories: string[] = [];
function temp(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-logger-'));
  directories.push(directory);
  return directory;
}

/** A log file whose folder can never be created, because a file sits where the folder would go. */
function unopenableLogFile(): string {
  const blocker = path.join(temp(), 'blocker');
  fs.writeFileSync(blocker, '');
  return path.join(blocker, 'logs', 'mcp-whatsapp.log');
}

/** Stands in for stderr and keeps what was written. */
function fakeStderr() {
  let text = '';
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += chunk.toString();
      done();
    },
  });
  return { stream, text: () => text };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('where the log file goes', () => {
  it('uses the per-user folder, whatever folder the server was started from', () => {
    vi.stubEnv('LOG_FILE', '');
    expect(logFilePath()).toBe(path.join(userDataRoot(), 'logs', 'mcp-whatsapp.log'));
    expect(logFilePath().startsWith(process.cwd())).toBe(false);
  });

  it('LOG_FILE chooses another file', () => {
    expect(logFilePath({ LOG_FILE: ' custom/server.log ' })).toBe(path.resolve('custom/server.log'));
  });
});

describe('log file trouble never stops the server', () => {
  it('writes each line to the file straight away, creating its folder', () => {
    const file = path.join(temp(), 'nested', 'server.log');
    const warn = vi.fn();
    const log = createLogger({ file, stderr: fakeStderr().stream, warn });
    log.info('hello file');
    expect(fs.readFileSync(file, 'utf8')).toContain('"msg":"hello file"');
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs to stderr only, after one warning, when the log file cannot be opened', async () => {
    // Claude Desktop starts servers in C:\Windows\System32, where 1.5.0 could not open its
    // log file. The failure surfaced later as an uncaught error, and logging that error
    // threw again inside the crash handler, which ended the process.
    const warn = vi.fn();
    const stderr = fakeStderr();
    const log = createLogger({ file: unopenableLogFile(), stderr: stderr.stream, warn });
    expect(() => log.error('Uncaught Exception:', new Error('first'))).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(() => log.error('second')).not.toThrow();
    await vi.waitFor(() => expect(stderr.text()).toContain('second'));
    expect(stderr.text()).toContain('Uncaught Exception: Error: first');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^Could not open the log file .*mcp-whatsapp\.log .*stderr only/);
  });

  it('stops writing the file after a failed write, says so once and never throws', () => {
    const warn = vi.fn();
    const sink = openLogFile(path.join(temp(), 'server.log'), warn);
    expect(sink).toBeDefined();
    const write = vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });
    expect(() => sink!.write('one\n')).not.toThrow();
    expect(() => sink!.write('two\n')).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^Stopped writing the log file .*server\.log \(ENOSPC/);
  });
});
