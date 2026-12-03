import express from 'express';
import type { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import http from 'http';
import dotenv from 'dotenv';
import path from 'path';
import { chromiumManager } from './chromiumManager.ts';
import {
  createCoreAuthMiddleware,
  getCoreAuthConfig,
  isAllowedOrigin,
} from './coreAuth.ts';
import { createExtensionRouter } from './server/routes/extensionRoutes.ts';
import { createSystemRouter } from './server/routes/systemRoutes.ts';
import { createBrowserRouter } from './server/routes/browserRoutes.ts';
import { handleAgentStep } from './server/agent/stepHandler.ts';
import { attachScreencastWebSocket } from './server/ws/screencastWs.ts';

dotenv.config();

const app = express();
const server = http.createServer(app);
const PORT = 3000;

app.use(express.json({ limit: '25mb' }));

// Allow Firefox extension sidebar and popup to communicate freely with CORS + credentials
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  const origin = req.headers.origin;
  const { allowedOrigins } = getCoreAuthConfig();
  if (origin) {
    if (isAllowedOrigin(origin, allowedOrigins, req)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(createCoreAuthMiddleware());

app.use(createExtensionRouter());
app.use(createSystemRouter());
app.use(createBrowserRouter());
app.post('/api/agent/step', handleAgentStep);

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve('.', 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve('.', 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  attachScreencastWebSocket(server);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
    // Pre-initialize real Chromium browser asynchronously after port 3000 is open for health probes
    setImmediate(() => {
      chromiumManager.init().catch((err) => {
        console.warn('Chromium initial launch warning (will retry on first request):', err.message);
      });
    });
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
