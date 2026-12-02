import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROJECT_ROOT, initializeMcp, killOwnTestBrowsers, sleep, spawnServer, type ServerHandle } from './helpers.js';

/**
 * With whatsapp-web.js 1.34.8, a WhatsApp Web reload during start-up raced the reconnect:
 * web.js was still working on the old page when the reconnect closed that browser, and the
 * rejection it left unhandled ("Attempted to use detached Frame") shut the whole server down.
 * The fixture leaves such a rejection unhandled three seconds after start.
 */
const fixture = pathToFileURL(path.join(PROJECT_ROOT, 'test', 'e2e', 'fixtures', 'stray-rejection.mjs')).href;

let server: ServerHandle;

beforeAll(async () => {
  server = spawnServer([], { NODE_OPTIONS: `--import=${fixture}` });
  await initializeMcp(server);
});

afterAll(async () => {
  server.proc.stdin.end(); // triggers graceful shutdown
  await sleep(8000);
  if (server.proc.exitCode === null) server.stop();
  killOwnTestBrowsers();
});

describe('an unhandled promise rejection', () => {
  it('is logged', async () => {
    const deadline = Date.now() + 15_000;
    while (!/stray rejection/.test(server.stderr()) && Date.now() < deadline) {
      await sleep(250);
    }
    expect(server.stderr()).toMatch(/Unhandled Promise Rejection \(the server keeps running\): Error: stray rejection/);
  });

  it('does not stop the server', async () => {
    await sleep(2000); // the old handler shut down within a moment
    expect(server.proc.exitCode).toBeNull();
    const response = await server.rpc(2, 'tools/call', { name: 'ping', arguments: {} });
    const content = (response.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toBe('pong');
  });

  it('still exits cleanly when the client closes stdin', async () => {
    server.proc.stdin.end();
    const deadline = Date.now() + 15_000;
    while (server.proc.exitCode === null && Date.now() < deadline) {
      await sleep(250);
    }
    expect(server.proc.exitCode).toBe(0);
  });
});
