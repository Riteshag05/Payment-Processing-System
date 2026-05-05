export type PaymentStatus = 'PENDING' | 'PROCESSING' | 'SUCCESS' | 'FAILED';

export const TERMINAL_STATUSES: ReadonlySet<PaymentStatus> = new Set(['SUCCESS', 'FAILED']);

/** Allowed forward state transitions. Same-state writes are forbidden here. */
export const ALLOWED_TRANSITIONS: Record<PaymentStatus, ReadonlyArray<PaymentStatus>> = {
  PENDING: ['PROCESSING', 'SUCCESS', 'FAILED'],
  PROCESSING: ['SUCCESS', 'FAILED', 'PENDING'], // PENDING => scheduled retry
  SUCCESS: [],
  FAILED: [],
};

export interface Payment {
  id: string;
  idempotencyKey: string;
  amount: number;
  currency: string;
  customerId: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  status: PaymentStatus;
  gatewayPaymentId: string | null;
  gatewayName: string | null;
  failureReason: string | null;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  version: number;
  lockedAt: number | null;
  lockedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreatePaymentInput {
  idempotencyKey: string;
  amount: number;
  currency: string;
  customerId: string;
  description?: string;
  metadata?: Record<string, unknown>;
  maxAttempts?: number;
}

export interface PaymentEvent {
  id: number;
  paymentId: string;
  eventType: string;
  fromStatus: PaymentStatus | null;
  toStatus: PaymentStatus | null;
  metadata: Record<string, unknown> | null;
  createdAt: number;
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  paymentId: string;
  responseBody: string | null;
  responseStatus: number | null;
  createdAt: number;
  expiresAt: number;
}

export type WebhookEventType =
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.processing';

export interface WebhookPayload {
  event_id: string;
  event_type: WebhookEventType;
  gateway_payment_id: string;
  payment_id?: string;
  occurred_at: number;
  data: {
    status: 'SUCCESS' | 'FAILED' | 'PROCESSING';
    amount?: number;
    currency?: string;
    failure_reason?: string;
  };
}

export interface WebhookEventRecord {
  id: string;
  paymentId: string | null;
  gatewayPaymentId: string | null;
  eventType: string;
  payload: string;
  signature: string | null;
  processed: number;
  processedAt: number | null;
  error: string | null;
  receivedAt: number;
}

export const isTransitionAllowed = (from: PaymentStatus, to: PaymentStatus): boolean => {
  if (from === to) return false;
  return ALLOWED_TRANSITIONS[from].includes(to);
};
