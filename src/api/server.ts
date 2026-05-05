import express, { Express } from 'express';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { rateLimit } from './middleware/rateLimit';
import { paymentsRouter } from './routes/payments';
import { webhooksRouter } from './routes/webhooks';
import { PaymentService } from '../services/paymentService';
import { WebhookService } from '../services/webhookService';
import { paymentRepo } from '../models/paymentRepo';

export interface BuildAppDeps {
  paymentService: PaymentService;
  webhookService: WebhookService;
  rateLimitOpts?: { refillPerSec: number; burst: number };
}

export function buildApp(deps: BuildAppDeps): Express {
  const app = express();

  // Capture raw body for HMAC verification on webhook routes.
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, _res, buf) => {
        (req as { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  // Health check — no rate limit.
  app.get('/health', (_req, res) => {
    res.json({ ok: true, counts: paymentRepo.countByStatus() });
  });

  // Light rate limit on the API surface. Tunable per-route in production.
  const limiter = rateLimit(deps.rateLimitOpts ?? { refillPerSec: 50, burst: 100 });
  app.use(limiter);

  app.use('/payments', paymentsRouter(deps.paymentService));
  app.use('/webhooks', webhooksRouter(deps.webhookService));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
