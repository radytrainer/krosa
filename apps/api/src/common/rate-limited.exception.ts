import { HttpException, HttpStatus } from '@nestjs/common';

/** 429 with a Retry-After header (set by HttpExceptionFilter from `retryAfterSeconds`). */
export class RateLimitedException extends HttpException {
  constructor(
    public readonly retryAfterSeconds: number,
    code = 'RATE_LIMITED',
    message = 'Too many requests. Try again later.',
  ) {
    super({ code, message, retryAfterSeconds }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/**
 * 503 with a Retry-After header: a protection the request needs cannot answer right now (the bot
 * sign-in when Redis is down fails closed). Expected and already logged by the caller, so the
 * exception filter does not log it as an error.
 */
export class TemporarilyUnavailableException extends HttpException {
  constructor(
    public readonly retryAfterSeconds: number,
    code = 'SERVICE_UNAVAILABLE',
    message = 'The service is temporarily unavailable. Try again shortly.',
  ) {
    super({ code, message, retryAfterSeconds }, HttpStatus.SERVICE_UNAVAILABLE);
  }
}
