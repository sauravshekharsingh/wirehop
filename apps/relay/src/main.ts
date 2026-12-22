#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { ServerConfigError, createSiteServer, readConfig } from './server.js';

/**
 * Starts the server that hosts the page and the relay. Configuration, all optional:
 *
 * - `HOST` (127.0.0.1), `PORT` (8080)
 * - `WIREHOP_WEB_ROOT`: the built page; defaults to `apps/web/dist` in this repository
 * - `WIREHOP_TRUSTED_PROXIES` (0): proxies in front that append to `X-Forwarded-For`
 * - `WIREHOP_TLS_CERT`, `WIREHOP_TLS_KEY`: serve HTTPS directly
 */
function main(): void {
  const defaultRoot = fileURLToPath(new URL('../../web/dist', import.meta.url));
  let running;
  let config;
  try {
    config = readConfig(process.env, defaultRoot);
    running = createSiteServer(config);
  } catch (error) {
    if (!(error instanceof ServerConfigError)) throw error;
    console.error(`wirehop server: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const { server, stop } = running;
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`wirehop server: cannot listen (${error.code ?? 'error'})`);
    process.exitCode = 1;
  });
  const scheme = config.tls === undefined ? 'http' : 'https';
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;
    console.log(`wirehop server: ${scheme}://${config.host}:${String(port)}/`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      void stop();
    });
}

main();
