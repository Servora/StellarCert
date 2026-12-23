import { EventEmitter } from 'events';
import {
  CallHandler,
  ExecutionContext,
  RequestTimeoutException,
} from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { REQUEST_TIMEOUT_MS } from '../constants';
import {
  TimeoutInterceptor,
  RequestWithAbortSignal,
  getRequestAbortSignal,
  throwIfRequestAborted,
} from './timeout.interceptor';

function createMockHttpContext() {
  const request = {} as RequestWithAbortSignal;
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
  });

  const context = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;

  return { context, request, response };
}

describe('TimeoutInterceptor', () => {
  let interceptor: TimeoutInterceptor;

  beforeEach(() => {
    jest.useFakeTimers();
    interceptor = new TimeoutInterceptor();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('passes through responses that complete before timeout without aborting', async () => {
    const { context, request, response } = createMockHttpContext();
    let capturedSignal: AbortSignal | undefined;

    const next: CallHandler = {
      handle: () => {
        capturedSignal = getRequestAbortSignal();
        return of({ ok: true });
      },
    };

    // `of(...)` emits next+complete synchronously within subscribe(), so by
    // the time this Promise executor returns, finalize()'s teardown (which
    // removes the 'close' listener) has already run — no need to wait a
    // tick before asserting on it below.
    const result = await new Promise((resolve, reject) => {
      interceptor.intercept(context, next).subscribe({
        next: resolve,
        error: reject,
      });
    });

    expect(result).toEqual({ ok: true });
    expect(request.abortSignal).toBeDefined();
    expect(capturedSignal).toBe(request.abortSignal);
    expect(request.abortSignal?.aborted).toBe(false);
    expect(response.listenerCount('close')).toBe(0);
  });

  it('aborts the propagated AbortSignal and throws 408 when request times out', async () => {
    const { context, request, response } = createMockHttpContext();
    let capturedSignal: AbortSignal | undefined;
    const onAbort = jest.fn();

    const next: CallHandler = {
      handle: () =>
        new Observable(() => {
          capturedSignal = getRequestAbortSignal();
          capturedSignal?.addEventListener('abort', onAbort);
        }),
    };

    const pending = new Promise((resolve, reject) => {
      interceptor.intercept(context, next).subscribe({
        next: resolve,
        error: reject,
      });
    });
    // Rejection must be observed (even if only later, via the assertion
    // below) so Node doesn't flag it as an unhandled rejection.
    const result = pending.then(
      () => ({ status: 'resolved' as const }),
      (err) => ({ status: 'rejected' as const, err }),
    );

    jest.advanceTimersByTime(REQUEST_TIMEOUT_MS);

    const outcome = await result;
    expect(outcome.status).toBe('rejected');
    const err = (outcome as { status: 'rejected'; err: unknown }).err;
    expect(err).toBeInstanceOf(RequestTimeoutException);
    expect(capturedSignal).toBe(request.abortSignal);
    expect(capturedSignal?.aborted).toBe(true);
    expect(capturedSignal?.reason).toBeInstanceOf(RequestTimeoutException);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(response.listenerCount('close')).toBe(0);
  });

  it('propagates AbortSignal across async boundaries inside the handler', async () => {
    const { context, request } = createMockHttpContext();
    let signalAfterAwait: AbortSignal | undefined;

    const next: CallHandler = {
      handle: () =>
        new Observable((subscriber) => {
          void Promise.resolve().then(() => {
            signalAfterAwait = getRequestAbortSignal();
            throwIfRequestAborted();
            subscriber.next('done');
            subscriber.complete();
          });
        }),
    };

    const result = await new Promise((resolve, reject) => {
      interceptor.intercept(context, next).subscribe({
        next: resolve,
        error: reject,
      });
    });

    expect(result).toBe('done');
    expect(signalAfterAwait).toBe(request.abortSignal);
  });

  it('aborts the signal when the client disconnects before response ends', () => {
    const { context, request, response } = createMockHttpContext();
    const onAbort = jest.fn();

    const next: CallHandler = {
      handle: () =>
        new Observable(() => {
          getRequestAbortSignal()?.addEventListener('abort', onAbort);
        }),
    };

    const sub = interceptor.intercept(context, next).subscribe();

    response.emit('close');

    expect(request.abortSignal?.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledTimes(1);

    sub.unsubscribe();
    expect(response.listenerCount('close')).toBe(0);
  });

  it('rethrows non-timeout errors without aborting the signal', async () => {
    const { context, request, response } = createMockHttpContext();
    const boom = new Error('boom');

    const next: CallHandler = {
      handle: () => throwError(() => boom),
    };

    const result = await new Promise((resolve, reject) => {
      interceptor.intercept(context, next).subscribe({
        next: () => reject(new Error('Expected error')),
        error: (err) => resolve(err),
      });
    });

    expect(result).toBe(boom);
    expect(request.abortSignal?.aborted).toBe(false);
    expect(response.listenerCount('close')).toBe(0);
  });

  it('returns undefined from getRequestAbortSignal outside an intercepted request', () => {
    expect(getRequestAbortSignal()).toBeUndefined();
    expect(() => throwIfRequestAborted()).not.toThrow();
  });
});
