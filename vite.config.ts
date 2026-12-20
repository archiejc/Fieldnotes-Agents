import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {
  contentTypeForPdfjsAsset,
  copyPdfjsDistAssets,
  resolvePdfjsDevAssetPath,
} from './server/pdfjsAssets.ts';

function pdfjsDevMiddlewarePlugin() {
  return {
    name: 'pdfjs-dev-static-assets',
    apply: 'serve' as const,
    configureServer(server: { middlewares: { use: (path: string, fn: unknown) => void } }) {
      const pdfjsRoot = path.resolve(import.meta.dirname, 'node_modules/pdfjs-dist');
      server.middlewares.use('/pdfjs', (req: any, res: any) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const method = String(req.method ?? 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
          res.statusCode = 405;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              errorCode: 'METHOD_NOT_ALLOWED',
              code: 'METHOD_NOT_ALLOWED',
              error: 'Only GET and HEAD are allowed for /pdfjs assets.',
              message: 'Only GET and HEAD are allowed for /pdfjs assets.',
            }),
          );
          return;
        }
        const rawUrlPath = String(req.url ?? '/').split('?')[0] ?? '/';
        const assetPath = resolvePdfjsDevAssetPath(pdfjsRoot, rawUrlPath);
        if (!assetPath) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              errorCode: 'PDFJS_ASSET_NOT_FOUND',
              code: 'PDFJS_ASSET_NOT_FOUND',
              error: 'pdf.js runtime asset not found.',
              message: 'pdf.js runtime asset not found.',
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', contentTypeForPdfjsAsset(path.basename(assetPath)));
        res.setHeader('Cache-Control', 'public, max-age=86400');
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(assetPath);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
          }
          res.end(
            JSON.stringify({
              errorCode: 'PDFJS_ASSET_NOT_FOUND',
              code: 'PDFJS_ASSET_NOT_FOUND',
              error: 'pdf.js runtime asset not found.',
              message: 'pdf.js runtime asset not found.',
            }),
          );
        });
        stream.pipe(res);
      });
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      pdfjsDevMiddlewarePlugin(),
      // Copies src/assets into the build output so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        writeBundle({dir}): void {
          if (!dir) return;
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          if (fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, path.join(dir, 'src/assets'), {recursive: true, force: true});
          }
          const pdfjsRoot = path.resolve(import.meta.dirname, 'node_modules/pdfjs-dist');
          const pdfjsOut = path.join(dir, 'pdfjs');
          copyPdfjsDistAssets(pdfjsRoot, pdfjsOut);
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true'
        ? null
        : {ignored: ['**/.fieldnotes-data/**', '**/.agents/**']},
    },
  };
});
