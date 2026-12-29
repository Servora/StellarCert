import { AsyncLocalStorage } from 'async_hooks';
import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  RequestTimeoutException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, throwError, TimeoutError } from 'rxjs';
import { timeout, catchError, finalize } from 'rxjs/operators';
import { REQUEST_TIMEOUT_MS } from '../constants';

export interface RequestWithAbortSignal extends Request {
  abortSignal?: AbortSignal;
}

const requestAbortStorage = new AsyncLocalStorage<AbortSignal>();

/**
 * Returns the AbortSignal associated with the current HTTP request, if any.
 * Downstream services (DB queries, outbound HTTP calls, Stellar RPC calls)
 * can pass this signal to cancel in-flight work when the request times out
 * or the client disconnects.
 */
export function getRequestAbortSignal(): AbortSignal | undefined {
  return requestAbortStorage.getStore();
}

/**
 * Throws the abort reason if the current request has been aborted.
 */
export function throwIfRequestAborted(): void {
  requestAbortStorage.getStore()?.throwIfAborted();
}

/**
 * Timeout Interceptor
 * Enforces request timeout to prevent hanging requests and propagates
 * an AbortSignal to downstream operations so in-flight work can be cancelled
 * on timeout or premature client disconnect.
 */
@Injectable()
export class TimeoutInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const controller = new AbortController();
    let response: Response | undefined;

    const onResponseClose = () => {
      if (response && !response.writableEnded && !controller.signal.aborted) {
        controller.abort(new RequestTimeoutException('Client disconnected'));
      }
    };

    if (context.getType() === 'http') {
      const httpContext = context.switchToHttp();
      const request = httpContext.getRequest<
        RequestWithAbortSignal | undefined
      >();
      response = httpContext.getResponse<Response | undefined>();

      if (request) {
        request.abortSignal = controller.signal;
      }

      if (response && typeof response.on === 'function') {
        response.on('close', onResponseClose);
      }
    }

    return new Observable((subscriber) =>
      requestAbortStorage.run(controller.signal, () => {
        const subscription = next.handle().subscribe(subscriber);
        return () => subscription.unsubscribe();
      }),
    ).pipe(
      timeout(REQUEST_TIMEOUT_MS),
      catchError((err: unknown) => {
        if (err instanceof TimeoutError) {
          const timeoutException = new RequestTimeoutException(
            'Request timeout',
          );
          if (!controller.signal.aborted) {
            controller.abort(timeoutException);
          }
          return throwError(() => timeoutException);
        }
        return throwError(() => err);
      }),
      finalize(() => {
        if (response && typeof response.removeListener === 'function') {
          response.removeListener('close', onResponseClose);
        }
      }),
    );
  }
}
