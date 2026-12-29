import { MetricsService } from './metrics.service';

describe('MetricsService.normalizeRoute', () => {
  let service: MetricsService;

  beforeEach(() => {
    service = new MetricsService({ log: jest.fn() } as any);
  });

  it('normalizes certificate verification codes so each code shares one label', () => {
    const first = service.normalizeRoute(
      '/api/v1/certificates/verify/AB12CD34?foo=bar',
    );
    const second = service.normalizeRoute(
      '/api/v1/certificates/verify/ZX98YU76?foo=bar',
    );

    expect(first).toBe('/api/v1/certificates/verify/{code}');
    expect(second).toBe(first);
  });

  it('normalizes digits-only verification codes as codes rather than numeric ids', () => {
    expect(
      service.normalizeRoute('/api/v1/certificates/verify/12345678'),
    ).toBe('/api/v1/certificates/verify/{code}');
  });

  it('normalizes transfer confirmation codes', () => {
    expect(
      service.normalizeRoute(
        '/api/v1/certificates/transfers/confirm/AB12CD34EF56',
      ),
    ).toBe('/api/v1/certificates/transfers/confirm/{code}');
  });

  it('normalizes Stellar transaction hashes on the verification route', () => {
    const hash = 'a'.repeat(64);
    expect(
      service.normalizeRoute(`/api/v1/certificates/verify/stellar/${hash}`),
    ).toBe('/api/v1/certificates/verify/stellar/{hash}');
  });

  it('collapses other short alphanumeric code segments', () => {
    expect(
      service.normalizeRoute('/api/v1/certificates/AB12CD34/history'),
    ).toBe('/api/v1/certificates/{code}/history');
  });

  it('still normalizes numeric ids and UUIDs', () => {
    expect(service.normalizeRoute('/api/v1/certificates/123/pdf')).toBe(
      '/api/v1/certificates/{id}/pdf',
    );
    expect(
      service.normalizeRoute(
        '/api/v1/users/123e4567-e89b-12d3-a456-426614174000',
      ),
    ).toBe('/api/v1/users/{uuid}');
  });

  it('leaves static lowercase route segments unchanged', () => {
    expect(
      service.normalizeRoute('/api/v1/certificates/transfers/pending'),
    ).toBe('/api/v1/certificates/transfers/pending');
    expect(service.normalizeRoute('/api/v1/health/ready')).toBe(
      '/api/v1/health/ready',
    );
  });
});
