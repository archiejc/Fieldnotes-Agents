import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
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
          const workerSrc = path.join(pdfjsRoot, 'build/pdf.worker.min.mjs');
          if (fs.existsSync(workerSrc)) {
            fs.mkdirSync(pdfjsOut, {recursive: true});
            fs.cpSync(workerSrc, path.join(pdfjsOut, 'pdf.worker.min.mjs'), {force: true});
          }
          const cmapsSrc = path.join(pdfjsRoot, 'cmaps');
          if (fs.existsSync(cmapsSrc)) {
            fs.cpSync(cmapsSrc, path.join(pdfjsOut, 'cmaps'), {recursive: true, force: true});
          }
          const fontsSrc = path.join(pdfjsRoot, 'standard_fonts');
          if (fs.existsSync(fontsSrc)) {
            fs.cpSync(fontsSrc, path.join(pdfjsOut, 'standard_fonts'), {recursive: true, force: true});
          }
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
