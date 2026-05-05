import { Router, Request, Response, NextFunction } from 'express';
import { WebhookService } from '../../services/webhookService';
import { WebhookPayload } from '../../models/types';
import { ValidationError } from '../../utils/errors';

interface RawBodyRequest extends Request {
  rawBody?: string;
}

export function webhooksRouter(webhookService: WebhookService): Router {
  const r = Router();

  r.post('/gateway', (req: RawBodyRequest, res: Response, next: NextFunction) => {
    try {
      const sig = req.header('X-Signature');
      const raw = req.rawBody;
      if (!raw) {
        throw new ValidationError('raw body unavailable');
      }
      const payload = req.body as WebhookPayload;
      const result = webhookService.process(raw, sig, payload);
      // Return 200 even for duplicates / no-ops so the gateway stops retrying.
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return r;
}
