import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeMcp, killOwnTestBrowsers, sleep, spawnServer, type ServerHandle } from './helpers.js';

/**
 * Claude Desktop starts MCP servers in a folder nobody may write to: C:\Windows\System32 on
 * Windows, / on macOS. Version 1.5.0 put its log file and browser list there and crashed
 * before it answered. Started from such a folder, the server must answer, keep running while
 * WhatsApp starts in the background, write nothing there, and stop cleanly.
 */
const lockedFolder = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/';

let server: ServerHandle;

beforeAll(async () => {
  server = spawnServer([], {}, lockedFolder);
  await initializeMcp(server);
});

afterAll(async () => {
  server.proc.stdin.end(); // triggers graceful shutdown
  await sleep(8000);
  if (server.proc.exitCode === null) server.stop();
  killOwnTestBrowsers();
});

describe(`started from a folder it may not write to (${lockedFolder})`, () => {
  it('answers right away', async () => {
    const response = await server.rpc(2, 'tools/call', { name: 'ping', arguments: {} });
    const content = (response.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toBe('pong');
  });

  it('keeps running while WhatsApp starts and reaches the QR code', async () => {
    const response = await server.rpc(3, 'tools/call', { name: 'check_auth_status', arguments: {} }, 90_000);
    const content = (response.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toMatch(/not currently authenticated/i);
    expect(server.proc.exitCode).toBeNull();
  });

  it('writes nothing into that folder', () => {
    expect(fs.existsSync(path.join(lockedFolder, '.chrome-pids.json'))).toBe(false);
    expect(fs.existsSync(path.join(lockedFolder, 'logs', 'mcp-whatsapp.log'))).toBe(false);
  });

  it('keeps stdout protocol-clean (no stray output)', () => {
    expect(server.nonJsonStdout()).toEqual([]);
  });

  it('exits cleanly when the client closes stdin', async () => {
    server.proc.stdin.end();
    const deadline = Date.now() + 15_000;
    while (server.proc.exitCode === null && Date.now() < deadline) {
      await sleep(250);
    }
    expect(server.proc.exitCode).toBe(0);
  });
});
