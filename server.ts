import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBladeApiApp } from './server/apiApp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = Number(process.env.PORT || 3000);
const distDir = path.resolve(__dirname, 'dist');

app.disable('x-powered-by');
app.use(createBladeApiApp());

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false }));
  app.get('/{*path}', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.status(200).send('BLADE Admin Panel API server running. Run `npm run build` for static bundle.');
  });
}

app.listen(port, '0.0.0.0', () => {
  console.log(`BLADE Admin Server listening on http://0.0.0.0:${port}`);
});
