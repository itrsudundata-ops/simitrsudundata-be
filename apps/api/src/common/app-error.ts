import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';

export class AppError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = HttpStatus.BAD_REQUEST) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
  }
}

export function fail(message: string, statusCode = HttpStatus.BAD_REQUEST): never {
  throw new AppError(message, statusCode);
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    if (res.headersSent) {
      return;
    }

    if (exception instanceof AppError) {
      res.status(exception.statusCode).json({
        ok: false,
        error: exception.message,
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      let message = exception.message;
      if (typeof response === 'string') {
        message = response;
      } else if (response && typeof response === 'object' && 'message' in response) {
        const rawMsg = (response as Record<string, unknown>).message;
        message = Array.isArray(rawMsg) ? rawMsg.join(', ') : String(rawMsg);
      }
      res.status(status).json({
        ok: false,
        error: message,
      });
      return;
    }

    const err = exception instanceof Error ? exception : new Error(String(exception));
    this.logger.error(`Unhandled error: ${err.message}`, err.stack);
    const isDev = (process.env.NODE_ENV || 'development') !== 'production';
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      ok: false,
      error: isDev ? `Server error: ${err.message}` : 'Terjadi kesalahan pada server.',
    });
  }
}
