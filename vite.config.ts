import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Uploaded files and the database change while the app runs; they are not
    // source code, so they must not make the dev server reload the page.
    watch: {
      ignored: ['**/uploads/**', '**/widget-uploads/**', '**/homework-uploads/**', '**/database.sqlite*'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      'quill': path.resolve(__dirname, 'node_modules/react-quill-new/node_modules/quill'),
    },
  },
});
