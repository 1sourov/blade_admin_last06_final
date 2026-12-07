import express, { type NextFunction, type Request, type Response } from 'express';
import { autoScannerScheduler } from './autoScannerScheduler';
import { createModerationRouter } from './moderationRouter';
import { createR2Router } from './r2Router';

export function createBladeApiApp(options?: { startScheduler?: boolean }): express.Express {
  const app = express();
  app.disable('x-powered-by');

  if (options?.startScheduler !== false && process.env.NODE_ENV !== 'test') {
    autoScannerScheduler.init();
  }

  const moderationRouter = createModerationRouter();
  const r2Router = createR2Router();

  app.use('/api/r2/moderation', moderationRouter);
  app.use('/api/r2', r2Router);
  app.use('/api/moderation', moderationRouter);

  // Never allow unmatched /api/r2 or /api/moderation requests to fall through to Vite HTML fallback
  app.use((req: Request, res: Response, next: NextFunction) => {
    const url = req.originalUrl || req.url || '';
    if (url.startsWith('/api/r2') || url.startsWith('/api/moderation')) {
      res.status(404).json({ error: `API endpoint not found: ${req.method} ${url}` });
      return;
    }
    next();
  });

  // Always serialize any uncaught Express/body-parser error as JSON
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const status =
      err && typeof err === 'object' && 'status' in err && Number.isInteger((err as { status: number }).status)
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : 'Internal server API error.';
    res.status(status >= 400 && status <= 599 ? status : 500).json({ error: message });
  });

  return app;
}
