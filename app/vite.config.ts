import { classroomPlugin } from './server/classroom.mjs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), classroomPlugin()],
  base: './',
  worker: { format: 'es' },
});
