import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

export default defineConfig({
  publicDir: 'public',
  server: {
    port: 5173,
    strictPort: false,
  },
  plugins: [
    {
      name: 'copy-root-models',
      closeBundle() {
        const srcModels = path.resolve(process.cwd(), 'models');
        const dstModels = path.resolve(process.cwd(), 'dist', 'models');
        if (fs.existsSync(srcModels)) {
          fs.cpSync(srcModels, dstModels, { recursive: true });
        }
      },
    },
  ],
});
