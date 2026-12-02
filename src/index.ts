#!/usr/bin/env node
// Load environment variables from .env file
import 'dotenv/config';
import util from 'util';

// With the stdio transport, stdout carries the MCP JSON-RPC stream, so nothing
// else may ever write to it. Redirect all console output (including from
// third-party libraries) to stderr, which MCP clients surface as server logs.
// This is done unconditionally: it is equally correct for the HTTP transport.
{
  const toStderr = (...args: unknown[]): void => {
    process.stderr.write(util.format(...args) + '\n');
  };
  console.log = console.info = console.debug = console.warn = console.error = toStderr;
}

import { WhatsAppMcpServer } from './server.js';
import { log } from './utils/logger.js';
import { packageVersion } from './utils/version.js';

// Global reference to the server instance
let serverInstance: WhatsAppMcpServer | null = null;
// Flag to track if shutdown is in progress to prevent multiple shutdown attempts
let isShuttingDown = false;

/**
 * Gracefully shutdown the server and clean up resources
 */
async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  // Prevent multiple shutdown attempts
  if (isShuttingDown) {
    log.info('Shutdown already in progress, ignoring additional signal');
    return;
  }
  
  isShuttingDown = true;
  log.info(`Received ${signal}. Shutting down gracefully...`);

  // Hard watchdog: a stdio child must never outlive its MCP client for long.
  // If graceful shutdown wedges (e.g. puppeteer teardown hangs), force-exit so
  // no zombie process keeps the WhatsApp session directory locked - that lock
  // is what breaks every subsequent server start with "browser already running".
  const SHUTDOWN_WATCHDOG_MS = 10_000;
  const watchdog = setTimeout(() => {
    log.error(`Graceful shutdown did not complete within ${SHUTDOWN_WATCHDOG_MS / 1000}s; forcing exit.`);
    process.exit(1);
  }, SHUTDOWN_WATCHDOG_MS);
  watchdog.unref?.();

  try {
    if (serverInstance) {
      // Use the server's shutdown method to clean up resources
      await serverInstance.shutdown();
      // Set to null to prevent multiple shutdown attempts
      serverInstance = null;
    }
    
    log.info('Shutdown completed successfully');

    // Brief pause to let logs flush before exiting. Kept short: stock-SDK MCP
    // clients TerminateProcess us ~2s after closing stdin, so time spent here
    // is time stolen from the teardown work above.
    setTimeout(() => {
      process.exit(exitCode);
    }, 100);
  } catch (error) {
    log.error('Error during graceful shutdown:', error);

    // Use a timeout to allow error logs to be flushed before exiting
    setTimeout(() => {
      process.exit(1);
    }, 100);
  }
}

// Handle process termination signals
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

/**
 * The last-resort handlers below must never throw themselves: an error thrown
 * there ends the process at once, skips the graceful shutdown and hides the
 * original error behind the new one. So if logging fails, write to stderr.
 */
function reportError(message: string, error: unknown): void {
  try {
    log.error(message, error);
  } catch {
    try {
      process.stderr.write(`${message} ${util.format(error)}\n`);
    } catch {
      // Nowhere left to report it.
    }
  }
}

// Handle uncaught exceptions: the process state may be broken, so shut down.
process.on('uncaughtException', (error) => {
  reportError('Uncaught Exception:', error);
  gracefulShutdown('uncaughtException', 1);
});

// Handle unhandled promise rejections: log them and keep running. They come
// from a library's own event handlers when the page they work on goes away,
// e.g. web.js still handling a WhatsApp Web reload ("Attempted to use detached
// Frame") while a reconnect closes that browser. The WhatsApp client recovers
// on its own; shutting down here would only cut every MCP client off.
process.on('unhandledRejection', (reason) => {
  reportError('Unhandled Promise Rejection (the server keeps running):', reason);
});

async function main() {
  // One-line banner with pid: multiple server processes share the same log
  // file, so the pid is what lets you tell their lifecycles apart.
  log.info(
    `Starting WhatsApp MCP Server v${packageVersion()} (pid ${process.pid}, node ${process.version}, cwd ${process.cwd()})`,
  );

  serverInstance = new WhatsAppMcpServer();

  // Determine transport from command line arguments or environment variables.
  // Default: stdio. '--http' (or TRANSPORT=http) serves Streamable HTTP.
  // '--sse' / TRANSPORT=sse are accepted as deprecated aliases for http.
  const wantsHttp =
    process.argv.includes('--http') ||
    process.argv.includes('--sse') ||
    process.env.TRANSPORT === 'http' ||
    process.env.TRANSPORT === 'sse';
  if (process.argv.includes('--sse') || process.env.TRANSPORT === 'sse') {
    log.warn(
      "The SSE transport has been replaced by Streamable HTTP; '--sse' now starts the Streamable HTTP transport (endpoint: /mcp).",
    );
  }
  const transportType = wantsHttp ? ('http' as const) : ('stdio' as const);

  try {
    await serverInstance.start(transportType);
    log.info(`WhatsApp MCP Server started with ${transportType} transport.`);
  } catch (error) {
    log.error('Failed to start server:', error);
    await gracefulShutdown('startup failure', 1);
  }
}

main();
