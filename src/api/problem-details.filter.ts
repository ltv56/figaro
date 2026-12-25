import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ZodError } from 'zod';
import {
  LastAdminError,
  StaffEmailTakenError,
  StaffUserNotFoundError,
} from '../auth/users.js';
import { ConversationNotFoundError } from '../conversation/worker.js';
import {
  StockCountBelowReservedError,
  StockCountConflictError,
  StockCountNotFoundError,
} from '../inventory/stock-counts.js';
import {
  CreditLimitExceededError,
  IdempotencyKeyMismatchError,
  InsufficientStockError,
} from '../orders/approve.js';
import { InvalidOrderEditError } from '../orders/sales-actions.js';
import {
  OrderConflictError,
  OrderNotFoundError,
} from '../orders/state-machine.js';
import { AuthError } from './auth.js';
import { RateLimitExceededError } from './rate-limit.js';

interface HttpRequestLike {
  originalUrl?: string;
}

interface HttpResponseLike {
  status(code: number): {
    type(contentType: string): {
      json(body: unknown): void;
    };
  };
}

// RFC 9457 application/problem+json error formatting
// Postgres 22003: a value, or a sum with stored data, does not fit its column
function isNumericOutOfRange(exception: unknown): boolean {
  return (
    exception instanceof Error &&
    (exception as Error & { code?: unknown }).code === '22003'
  );
}

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<HttpResponseLike>();
    const req = ctx.getRequest<HttpRequestLike>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let title = 'Internal Server Error';
    let detail = 'Unexpected error';
    const extra: Record<string, unknown> = {};

    if (exception instanceof ZodError) {
      status = HttpStatus.BAD_REQUEST;
      title = 'Validation Failed';
      detail = exception.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      extra['issues'] = exception.issues;
    } else if (exception instanceof AuthError) {
      status = exception.statusCode;
      title = status === 401 ? 'Unauthorized' : 'Forbidden';
      detail = exception.message;
    } else if (exception instanceof StaffEmailTakenError) {
      status = HttpStatus.CONFLICT;
      title = 'Email Already Used';
      detail = exception.message;
    } else if (exception instanceof StaffUserNotFoundError) {
      status = HttpStatus.NOT_FOUND;
      title = 'Staff Account Not Found';
      detail = exception.message;
    } else if (exception instanceof LastAdminError) {
      status = HttpStatus.CONFLICT;
      title = 'Last Admin';
      detail = exception.message;
    } else if (exception instanceof IdempotencyKeyMismatchError) {
      status = HttpStatus.UNPROCESSABLE_ENTITY;
      title = 'Idempotency Key Payload Mismatch';
      detail = exception.message;
    } else if (exception instanceof InsufficientStockError) {
      status = HttpStatus.CONFLICT;
      title = 'Insufficient Stock';
      detail = exception.message;
      extra['shortfalls'] = exception.shortfalls;
    } else if (exception instanceof CreditLimitExceededError) {
      status = HttpStatus.CONFLICT;
      title = 'Credit Limit Exceeded';
      detail = exception.message;
      Object.assign(extra, exception.details);
    } else if (exception instanceof OrderNotFoundError) {
      status = HttpStatus.NOT_FOUND;
      title = 'Order Not Found';
      detail = exception.message;
    } else if (exception instanceof ConversationNotFoundError) {
      status = HttpStatus.NOT_FOUND;
      title = 'Conversation Not Found';
      detail = exception.message;
    } else if (exception instanceof StockCountNotFoundError) {
      status = HttpStatus.NOT_FOUND;
      title = 'Stock Count Not Found';
      detail = exception.message;
    } else if (exception instanceof StockCountConflictError) {
      status = HttpStatus.CONFLICT;
      title = 'Stock Count Conflict';
      detail = exception.message;
    } else if (exception instanceof StockCountBelowReservedError) {
      status = HttpStatus.CONFLICT;
      title = 'Stock Count Below Reserved';
      detail = exception.message;
      Object.assign(extra, exception.details);
    } else if (exception instanceof OrderConflictError) {
      status = HttpStatus.CONFLICT;
      title = 'Order Conflict';
      detail = exception.message;
      if (exception.latestOrder) {
        extra['latestOrder'] = exception.latestOrder;
      }
    } else if (exception instanceof InvalidOrderEditError) {
      status = HttpStatus.BAD_REQUEST;
      title = 'Invalid Order Edit';
      detail = exception.message;
    } else if (exception instanceof RateLimitExceededError) {
      status = HttpStatus.TOO_MANY_REQUESTS;
      title = 'Too Many Requests';
      detail = exception.message;
      extra['retryAfterSeconds'] = exception.retryAfterSeconds;
    } else if (isNumericOutOfRange(exception)) {
      status = HttpStatus.BAD_REQUEST;
      title = 'Number Out Of Range';
      detail = 'A number in the request is too large';
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      title = exception.name;
      detail =
        typeof body === 'string'
          ? body
          : typeof body === 'object' && body !== null && 'message' in body
            ? String((body as { message: unknown }).message)
            : exception.message;
      if (typeof body === 'object' && body !== null && 'errors' in body) {
        extra['errors'] = (body as { errors: unknown }).errors;
      }
    } else {
      // The message may name tables or constraints, so it stays in the log
      this.logger.error(
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    res
      .status(status)
      .type('application/problem+json')
      .json({
        type: `https://figaro.local/problems/${status}`,
        title,
        status,
        detail,
        instance: req.originalUrl,
        ...extra,
      });
  }
}
