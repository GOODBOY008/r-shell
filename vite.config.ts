import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { fileURLToPath } from 'url';

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],
  
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,

  // Rolldown emits one 3.4 MB entry chunk by default, which trips the 500 kB
  // warning and blocks the first paint on parsing code the shell does not need
  // yet. Split the predictable heavy vendors into their own cacheable chunks so
  // the entry stays small.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Only split heavy, self-contained packages. Splitting arbitrary
          // node_modules groups (react/radix/sonner/cmdk and friends) creates
          // cycles across chunk boundaries and breaks module init at runtime,
          // so everything else stays in the entry chunk.
          groups: [
            {
              name: 'vendor-xterm',
              test: /[\\/]node_modules[\\/]@xterm[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-charts',
              test: /[\\/]node_modules[\\/](recharts|victory-vendor|d3-[^\\/]+|react-smooth|decimal\.js-light)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-editor',
              test: /[\\/]node_modules[\\/](@codemirror|@lezer)[\\/]/,
              priority: 30,
            },
            // Do not group src/locales here: i18n.ts statically imports only
            // en.json and dynamically imports the rest, so rolldown emits the
            // other locales as on-demand chunks. A manual group would merge
            // them back into one eagerly preloaded chunk.
          ],
        },
      },
    },
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
