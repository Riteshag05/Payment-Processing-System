import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { paymentRepo } from '../../models/paymentRepo';
import { idempotencyRepo } from '../../models/idempotencyRepo';
import { ValidationError } from '../../utils/errors';
import { PaymentService } from '../../services/paymentService';
import { hashRequest } from '../../services/idempotencyService';

const createSchema = z.object({
  amount: z.number().int().positive(),
  currency: z.string().min(3).max(3),
  customerId: z.string().min(1),
  description: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
});

const serializePayment = (p: ReturnType<typeof paymentRepo.getById>) => {
  if (!p) return null;
  return {
    id: p.id,
    status: p.status,
    amount: p.amount,
    currency: p.currency,
    customerId: p.customerId,
    description: p.description,
    metadata: p.metadata,
    gatewayPaymentId: p.gatewayPaymentId,
    gatewayName: p.gatewayName,
    failureReason: p.failureReason,
    attempts: p.attempts,
    maxAttempts: p.maxAttempts,
    nextRetryAt: p.nextRetryAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
};

export function paymentsRouter(paymentService: PaymentService): Router {
  const r = Router();

  // POST /payments — initiate. Requires Idempotency-Key header.
  r.post('/', (req: Request, res: Response, next: NextFunction) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key');
      if (!idempotencyKey) {
        throw new ValidationError('Idempotency-Key header is required');
      }
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('invalid request body', parsed.error.flatten());
      }

      // Replay-cached response: if the same key already has a saved response,
      // return it byte-for-byte (and the original status code).
      const cached = idempotencyRepo.get(idempotencyKey);
      if (cached?.responseBody && cached.responseStatus) {
        const expectedHash = hashRequest({
          amount: parsed.data.amount,
          currency: parsed.data.currency,
          customerId: parsed.data.customerId,
          description: parsed.data.description ?? null,
          metadata: parsed.data.metadata ?? null,
        });
        if (cached.requestHash !== expectedHash) {
          throw new ValidationError(
            'Idempotency-Key reused with a different request body'
          );
        }
        res.status(200).type('application/json').send(cached.responseBody);
        return;
      }

      const result = paymentService.createPayment({
        idempotencyKey,
        ...parsed.data,
      });

      const status = result.reused ? 200 : 201;
      const body = JSON.stringify({ payment: serializePayment(result.payment), reused: result.reused });
      idempotencyRepo.saveResponse(idempotencyKey, status, body);
      res.status(status).type('application/json').send(body);
    } catch (err) {
      next(err);
    }
  });

  // GET /payments/:id
  r.get('/:id', (req, res, next) => {
    try {
      const p = paymentService.getPayment(req.params.id);
      res.json({ payment: serializePayment(p) });
    } catch (err) {
      next(err);
    }
  });

  // GET /payments/:id/events — full lifecycle audit log
  r.get('/:id/events', (req, res, next) => {
    try {
      const events = paymentService.listEvents(req.params.id);
      res.json({ events });
    } catch (err) {
      next(err);
    }
  });

  // POST /payments/:id/process — synchronous processing (mostly for tests / demos)
  r.post('/:id/process', async (req, res, next) => {
    try {
      const p = await paymentService.processPayment(req.params.id);
      res.json({ payment: serializePayment(p) });
    } catch (err) {
      next(err);
    }
  });

  // GET /payments — basic listing & status counts
  r.get('/', (_req, res, next) => {
    try {
      res.json({ counts: paymentRepo.countByStatus() });
    } catch (err) {
      next(err);
    }
  });

  return r;
}
