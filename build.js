// build.js — bundle server.js → dist/server.js (only needed if you deploy the bundle)
import { build } from 'esbuild';

build({
  entryPoints: ['server.js'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: 'dist/server.js',
  packages: 'external', // auto-external all node_modules — simpler & safer
  minify: false,
  sourcemap: true,
  define: { 'process.env.NODE_ENV': '"production"' },
}).catch(() => process.exit(1));