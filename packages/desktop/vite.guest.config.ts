import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';

function guestBoundary(): Plugin {
  return {
    name: 'guest-browser-boundary',
    generateBundle() {
      for (const id of this.getModuleIds()) {
        if (id.startsWith('node:') || builtinModules.includes(id)
          || /electron|__vite-browser-external|\/preload\/|\/src\/main\/|\/renderer\/(?:stores|voice)\/|\/remote-client\/dist\/(?:pair|supervisor|client|actions|host-store)\.js/.test(id)) {
          this.error(`Native or private module in guest bundle: ${id}`);
        }
      }
    },
  };
}
export default defineConfig({
  root: fileURLToPath(new URL('./src/guest', import.meta.url)),
  base: '/',
  publicDir: false,
  envPrefix: [],
  plugins: [react(), tailwindcss(), guestBoundary()],
  build: {
    outDir: fileURLToPath(new URL('./out/guest', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
  },
});
