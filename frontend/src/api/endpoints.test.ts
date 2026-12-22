import { vi } from 'vitest';
import * as endpoints from './endpoints';
import { tokenStorage } from './tokens';
import { ApiError } from './types';

describe('frontend api endpoints', () => {
  it('does not expose a runtime toggleDummyData helper', () => {
    expect((endpoints as Record<string, unknown>).toggleDummyData).toBeUndefined();
  });

  it('fetches certificate history and maps audit log items to ActivityItem', async () => {
    const mockResponse = [
      {
        id: 'audit-1',
        action: 'Certificate verified',
        description: 'Verified certificate',
        timestamp: Date.now().toString(),
      },
    ];

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => mockResponse,
    }) as unknown as typeof global.fetch;

    const history = await endpoints.auditApi.getCertificateHistory('cert-1');

    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      type: 'verify',
      description: 'Verified certificate',
    });
  });

  it('throws a real ApiError carrying the backend message on HTTP errors', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({
        message: 'Invalid confirmation code',
        statusCode: 400,
        error: 'Bad Request',
      }),
    }) as unknown as typeof global.fetch;

    let thrown: unknown;
    try {
      await endpoints.apiClient('/certificate-transfers/approve');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).message).toBe('Invalid confirmation code');
    expect((thrown as ApiError).statusCode).toBe(400);
  });

  it('uses the refreshed access token when retrying after a 401', async () => {
    tokenStorage.setAccessToken('expired-token');
    const refreshedUser = {
      id: 'user-1',
      email: 'user@example.com',
      firstName: 'Test',
      lastName: 'User',
      role: 'issuer',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ message: 'Unauthorized', statusCode: 401 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ accessToken: 'fresh-token', user: refreshedUser }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ result: 'success' }),
      });
    global.fetch = fetchMock as unknown as typeof global.fetch;

    await expect(endpoints.apiClient('/protected')).resolves.toEqual({ result: 'success' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][1]?.headers).toBeInstanceOf(Headers);
    expect((fetchMock.mock.calls[2][1]?.headers as Headers).get('Authorization'))
      .toBe('Bearer fresh-token');
  });

  it('refreshes an expired token and retries the audit CSV export', async () => {
    tokenStorage.setAccessToken('expired-token');
    const csv = new Blob(['id,action\n1,LOGIN'], { type: 'text/csv' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ message: 'Unauthorized', statusCode: 401 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          accessToken: 'fresh-token',
          user: { id: 'admin-1', email: 'admin@example.com', role: 'admin' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        blob: async () => csv,
      });
    global.fetch = fetchMock as unknown as typeof global.fetch;

    await expect(
      endpoints.auditApi.exportCsv({ action: 'LOGIN' }),
    ).resolves.toBe(csv);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toContain('/audit/export?action=LOGIN');
    expect(fetchMock.mock.calls[1][0]).toContain('/auth/refresh');
    expect(fetchMock.mock.calls[2][0]).toContain('/audit/export?action=LOGIN');
    expect((fetchMock.mock.calls[2][1]?.headers as Headers).get('Authorization'))
      .toBe('Bearer fresh-token');
  });

  it('throws an ApiError when the audit CSV export fails', async () => {
    tokenStorage.setAccessToken('token');
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ message: 'Admins only', statusCode: 403 }),
    }) as unknown as typeof global.fetch;

    await expect(endpoints.auditApi.exportCsv()).rejects.toMatchObject({
      message: 'Admins only',
    });
  });

  it('encodes reserved characters in certificate serial numbers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: true }),
    });
    global.fetch = fetchMock as unknown as typeof global.fetch;

    await endpoints.verifyCertificate('serial /?#');

    expect(fetchMock.mock.calls[0][0]).toContain(
      '/certificates/verify/serial%20%2F%3F%23',
    );
  });

  it('encodes reserved characters in findCertBySerialNumber', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'cert-1' }),
    });
    global.fetch = fetchMock as unknown as typeof global.fetch;

    await endpoints.findCertBySerialNumber('serial /?#');

    expect(fetchMock.mock.calls[0][0]).toContain(
      '/certificates/serial/serial%20%2F%3F%23',
    );
  });
});
