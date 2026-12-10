/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFileSync } from 'node:fs';
import { createApi } from './server/api.ts';
import { loadEnv } from './server/env.ts';

const version = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** In `npm run dev`, the same /api as `npm start`, on Vite's own port. */
function localApi(): Plugin {
  return {
    name: 'sofa-podcasts-api',
    configureServer(server) {
      const env = loadEnv(process.cwd());
      const hosts = () => {
        const address = server.httpServer?.address();
        const port = typeof address === 'object' && address ? address.port : 5173;
        return [`127.0.0.1:${port}`, `localhost:${port}`];
      };
      const api = createApi({ env, version, allowedHosts: hosts });
      server.middlewares.use((req, res, next) => {
        api(req, res).then((handled) => { if (!handled) next(); }, next);
      });
    },
  };
}

export default defineConfig({
  plugins: [svelte(), localApi()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  server: { host: '127.0.0.1', port: 5173, strictPort: false },
  build: { target: 'es2022', chunkSizeWarningLimit: 900 },
  // Component tests mount in jsdom: use Svelte's browser build there.
  ...(process.env.VITEST ? { resolve: { conditions: ['browser'] } } : {}),
  test: {
    environment: 'jsdom',
    testTimeout: 20_000, // whole-app tests, on a busy machine
    include: ['tests/**/*.test.ts'],
  },
});
