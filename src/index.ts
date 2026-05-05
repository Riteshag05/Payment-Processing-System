import { config } from './config';
import { getDb } from './db';
import { logger } from './utils/logger';
import { MockPaymentGateway } from './services/gatewaySimulator';
import { CircuitBreaker } from './services/circuitBreaker';
import { exponentialBackoff } from './services/retryPolicy';
import { PaymentService } from './services/paymentService';
import { WebhookService } from './services/webhookService';
import { PaymentQueue } from './queue/paymentQueue';
import { buildApp } from './api/server';

async function main() {
  // Initialize DB (creates schema if missing).
  getDb();

  const gateway = new MockPaymentGateway();
  const circuitBreaker = new CircuitBreaker(gateway.name);
  const paymentService = new PaymentService({
    gateway,
    circuitBreaker,
    retryPolicy: exponentialBackoff(),
  });
  const webhookService = new WebhookService(paymentService);

  const queue = new PaymentQueue(paymentService);
  queue.start();

  const app = buildApp({ paymentService, webhookService });
  const server = app.listen(config.port, () => {
    logger.info('server.listening', { port: config.port, env: config.env });
  });

  const shutdown = async (signal: string) => {
    logger.info('server.shutdown_initiated', { signal });
    server.close(() => logger.info('server.closed'));
    await queue.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error('server.fatal', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
