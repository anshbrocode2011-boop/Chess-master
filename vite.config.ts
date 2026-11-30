import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

/**
 * Rewrites Media Queries Level 4 range syntax (e.g. `(width<=860px)`) emitted by
 * Tailwind v4 / LightningCSS back to universally supported Level 3 syntax
 * (`(max-width:860px)`), so older Android browsers (Galaxy J2 Core / Chrome < 104)
 * apply all responsive mobile breakpoints reliably.
 */
function downgradeMediaRangeSyntax(css: string): string {
  return css
    .replace(/\(\s*(width|height)\s*<=\s*([^)]+)\)/g, '(max-$1:$2)')
    .replace(/\(\s*(width|height)\s*>=\s*([^)]+)\)/g, '(min-$1:$2)');
}

export default defineConfig(() => {
  return {
    build: {
      target: ['es2019', 'chrome66'],
      cssTarget: 'chrome66',
    },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'legacy-media-query-compat',
        enforce: 'post',
        transform(code, id) {
          if (id.endsWith('.css') || id.includes('.css?')) {
            const next = downgradeMediaRangeSyntax(code);
            if (next !== code) return {code: next, map: null};
          }
          return null;
        },
        generateBundle(_options, bundle) {
          for (const item of Object.values(bundle)) {
            if (item.type === 'asset' && item.fileName.endsWith('.css')) {
              const raw =
                typeof item.source === 'string'
                  ? item.source
                  : Buffer.from(item.source).toString('utf8');
              const fixed = downgradeMediaRangeSyntax(raw);
              if (fixed !== raw) {
                item.source = fixed;
              }
            }
          }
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
