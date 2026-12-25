import { createHmac, timingSafeEqual } from 'node:crypto';
import { AuthError } from './auth.js';

const DEFAULT_MAX_SKEW_SECONDS = 300;

export function signWebhookPayload(
  secret: string,
  timestampSeconds: number,
  rawBody: Buffer | string,
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const mac = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${bodyStr}`)
    .digest('hex');
  return `sha256=${mac}`;
}

export function verifyWebhookSignature(input: {
  secret: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: Buffer | string;
  nowMs?: number;
  maxSkewSeconds?: number;
}): void {
  if (!input.timestampHeader || !input.signatureHeader) {
    throw new AuthError(401, 'Missing webhook signature or timestamp header');
  }

  const ts = Number(input.timestampHeader.trim());
  if (!Number.isInteger(ts) || ts <= 0) {
    throw new AuthError(401, 'Invalid webhook timestamp');
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
  if (Math.abs(nowSec - ts) > maxSkew) {
    throw new AuthError(401, 'Webhook timestamp outside allowed replay window');
  }

  const sig = input.signatureHeader.trim();
  if (!sig.startsWith('sha256=')) {
    throw new AuthError(401, 'Unsupported webhook signature format');
  }

  const expected = signWebhookPayload(input.secret, ts, input.rawBody);
  const actualBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (
    actualBuf.length !== expectedBuf.length ||
    !timingSafeEqual(actualBuf, expectedBuf)
  ) {
    throw new AuthError(401, 'Invalid webhook signature');
  }
}
