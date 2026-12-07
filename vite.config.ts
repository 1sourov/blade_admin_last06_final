import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {createBladeApiApp} from './server/apiApp';

export default defineConfig(() => {
  const apiApp = createBladeApiApp();
  const handleApiMiddleware = (
    req: {url?: string},
    res: unknown,
    next: (err?: unknown) => void
  ) => {
    const url = req.url ?? '';
    if (url.startsWith('/api/r2') || url.startsWith('/api/moderation')) {
      apiApp(req as unknown as express.Request, res as unknown as express.Response, next);
      return;
    }
    next();
  };

  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'blade-api-middleware',
        configureServer(server) {
          server.middlewares.use(handleApiMiddleware);
        },
        configurePreviewServer(server) {
          server.middlewares.use(handleApiMiddleware);
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
