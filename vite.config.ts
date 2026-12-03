import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

export default defineConfig({
  base: './',
  publicDir: 'public',
  server: {
    port: 5173,
    strictPort: false,
  },
  plugins: [
    {
      name: 'copy-runtime-pajero-model',
      closeBundle() {
        const dstModels = path.resolve(process.cwd(), 'dist', 'models');
        fs.mkdirSync(dstModels, { recursive: true });
        for (const file of ['mitsubishi_pajero.glb', 'credits.txt']) {
          const src = path.resolve(process.cwd(), 'models', file);
          if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(dstModels, file));
          }
        }
      },
    },
  ],
});
