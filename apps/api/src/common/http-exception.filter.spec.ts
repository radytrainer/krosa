import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
  type ArgumentsHost,
} from '@nestjs/common';
import { HttpExceptionFilter, toErrorEnvelope } from './http-exception.filter.js';

describe('toErrorEnvelope', () => {
  it('maps a plain HttpException to a default code', () => {
    const { status, body } = toErrorEnvelope(new NotFoundException('Student not found'), 'req-1');
    expect(status).toBe(404);
    expect(body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Student not found', requestId: 'req-1' },
    });
  });

  it('preserves an explicit code and extra fields', () => {
    const { body } = toErrorEnvelope(
      new ConflictException({ code: 'SYNC_IN_PROGRESS', message: 'Already running', jobId: 'j1' }),
    );
    expect(body.error).toMatchObject({
      code: 'SYNC_IN_PROGRESS',
      message: 'Already running',
      jobId: 'j1',
    });
  });

  it('turns ValidationPipe message arrays into details', () => {
    const { status, body } = toErrorEnvelope(
      new BadRequestException(['name should not be empty', 'code must match pattern']),
    );
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details).toEqual([
      { message: 'name should not be empty' },
      { message: 'code must match pattern' },
    ]);
  });

  it('keeps structured readiness information on 503', () => {
    const { status, body } = toErrorEnvelope(
      new ServiceUnavailableException({
        code: 'DEPENDENCY_UNAVAILABLE',
        checks: { redis: 'down' },
      }),
    );
    expect(status).toBe(503);
    expect(body.error).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', checks: { redis: 'down' } });
  });

  it('hides internal error details', () => {
    const { status, body } = toErrorEnvelope(new Error('connection string postgres://secret'));
    expect(status).toBe(500);
    expect(body.error.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});

describe('toErrorEnvelope, errors from outside Nest', () => {
  it('keeps a body parser 4xx status without exposing its message', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), { status: 413 });
    expect(toErrorEnvelope(tooLarge, 'req-1')).toEqual({
      status: 413,
      body: {
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'The request is too large',
          requestId: 'req-1',
        },
      },
    });
  });

  it('maps an unreachable database to 503, also when the driver error is nested', () => {
    const prisma = Object.assign(new Error('Cannot reach database'), { code: 'P1001' });
    const nested = new Error('query failed', {
      cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
    });
    for (const error of [prisma, nested]) {
      const { status, body } = toErrorEnvelope(error);
      expect(status).toBe(503);
      expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(JSON.stringify(body)).not.toContain('database');
    }
  });

  it('stays an opaque 500 for anything else', () => {
    expect(toErrorEnvelope(new Error('boom')).status).toBe(500);
  });
});

function hostFor(req: object, res: object): ArgumentsHost {
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ArgumentsHost;
}

describe('HttpExceptionFilter logging', () => {
  it('logs the original error with the request id at error level, then answers opaquely', () => {
    const errorLog = vi.fn<(payload: unknown, message: string) => void>();
    const req = { id: 'req-abc', log: { error: errorLog } };
    const json = vi.fn<(body: unknown) => void>();
    const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));
    const res = { headersSent: false, status };

    new HttpExceptionFilter().catch(new Error('boom-secret'), hostFor(req, res));

    expect(errorLog).toHaveBeenCalledTimes(1);
    const [payload, message] = errorLog.mock.calls[0]!;
    expect(payload).toMatchObject({
      requestId: 'req-abc',
      error: {
        name: 'Error',
        message: 'boom-secret',
        stack: expect.stringContaining('boom-secret'),
      },
    });
    expect(message).toBe('Unhandled exception');
    expect(status).toHaveBeenCalledWith(500);
    const body = json.mock.calls[0]![0];
    expect(body).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        requestId: 'req-abc',
      },
    });
    expect(JSON.stringify(body)).not.toContain('boom-secret');
  });

  it('falls back to the Nest logger when pino-http has not attached req.log', () => {
    const filter = new HttpExceptionFilter();
    const logger = (filter as unknown as { logger: { error: (...args: unknown[]) => void } })
      .logger;
    const logSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const json = vi.fn<(body: unknown) => void>();
    const status = vi.fn<(code: number) => { json: typeof json }>(() => ({ json }));

    filter.catch(new Error('boom'), hostFor({ id: 'req-1' }, { headersSent: false, status }));

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[requestId=req-1]'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('boom'));
    logSpy.mockRestore();
  });
});
