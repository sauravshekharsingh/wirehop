import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import type { Connect, Plugin } from 'vite';
import { Relay, handleRelayRequest } from '../relay/src/relay.js';
import { serviceWorker } from './build/service-worker.js';

// The built page may load and connect only to itself. Applied to builds only, because the
// development server injects inline scripts for live reload. The hosting server sends the
// same policy as a header (`apps/relay/src/server.ts`); keep the two alike.
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function contentSecurityPolicy(): Plugin {
  return {
    name: 'wirehop-csp',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY },
        injectTo: 'head-prepend',
      },
    ],
  };
}

/**
 * Serves the relay from the same origin as the page, in the development and
 * preview servers. Tests, real-device trials and hosting use `apps/relay/src/server.ts`.
 */
function relay(): Plugin {
  const mount = (middlewares: Connect.Server): void => {
    const service = new Relay();
    middlewares.use((request, response, next) => {
      handleRelayRequest(service, request, response).then(
        (handled) => {
          if (!handled) next();
        },
        (error: unknown) => next(error),
      );
    });
  };
  return {
    name: 'wirehop-relay',
    configureServer: (server) => mount(server.middlewares),
    configurePreviewServer: (server) => mount(server.middlewares),
  };
}

/**
 * Phones need HTTPS to hold a device key. For trials on a LAN, point these at a certificate
 * and key for this machine; the browser on each device then asks once to accept it.
 */
const { WIREHOP_TLS_CERT, WIREHOP_TLS_KEY } = process.env;
const https =
  WIREHOP_TLS_CERT !== undefined && WIREHOP_TLS_KEY !== undefined
    ? { cert: readFileSync(WIREHOP_TLS_CERT), key: readFileSync(WIREHOP_TLS_KEY) }
    : undefined;

export default defineConfig({
  plugins: [contentSecurityPolicy(), relay(), serviceWorker()],
  ...(https === undefined ? {} : { preview: { https }, server: { https } }),
  resolve: {
    alias: {
      '@wirehop/web-core': fileURLToPath(
        new URL('../../packages/web-core/src/index.ts', import.meta.url),
      ),
    },
  },
  // No source maps: the built files are published, and a map hands out the source.
  build: { target: 'es2023', sourcemap: false },
});
