import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export type AuthRole =
  'customer' | 'sales' | 'warehouse' | 'accountant' | 'admin';

export interface AuthClaims {
  sub: string;
  tenantId: string;
  role: AuthRole;
  userId?: string;
  customerId?: string;
  exp: number;
}

const ClaimsSchema = z.object({
  sub: z.string().min(1),
  tenantId: z.string().uuid(),
  role: z.enum(['customer', 'sales', 'warehouse', 'accountant', 'admin']),
  userId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  exp: z.number().int(),
});

export class AuthError extends Error {
  constructor(
    public readonly statusCode: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

function b64urlEncode(data: string | Buffer): string {
  return Buffer.from(data).toString('base64url');
}

function b64urlDecode(str: string): string {
  return Buffer.from(str, 'base64url').toString('utf8');
}

export function getJwtSecret(): string {
  const secret = process.env['JWT_SECRET']?.trim();
  if (!secret || secret.length < 32) {
    throw new Error(
      'JWT_SECRET environment variable must be set (minimum 32 characters)',
    );
  }
  return secret;
}

export function signToken(
  claims: Omit<AuthClaims, 'exp'>,
  options?: { secret?: string; ttlSeconds?: number },
): string {
  const secret = options?.secret ?? getJwtSecret();
  const exp = Math.floor(Date.now() / 1000) + (options?.ttlSeconds ?? 86_400);
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64urlEncode(JSON.stringify({ ...claims, exp }));
  const sig = createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyToken(
  token: string,
  secret = getJwtSecret(),
): AuthClaims {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AuthError(401, 'Malformed bearer token');
  }
  const [header, payload, sig] = parts as [string, string, string];
  const expectedSig = createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw new AuthError(401, 'Invalid token signature');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(b64urlDecode(payload));
  } catch {
    throw new AuthError(401, 'Invalid token payload');
  }

  const parsed = ClaimsSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new AuthError(401, 'Invalid token claims');
  }

  if (parsed.data.exp < Math.floor(Date.now() / 1000)) {
    throw new AuthError(401, 'Token expired');
  }

  return parsed.data;
}

export function extractAuthClaims(
  authHeader: string | undefined,
  allowedRoles: readonly AuthRole[],
  secret = getJwtSecret(),
): AuthClaims {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AuthError(401, 'Missing Authorization Bearer token');
  }
  const claims = verifyToken(authHeader.slice('Bearer '.length).trim(), secret);
  if (!allowedRoles.includes(claims.role)) {
    throw new AuthError(
      403,
      `Role ${claims.role} is not permitted for this endpoint`,
    );
  }
  return claims;
}
