import { render, screen } from '@testing-library/react';
import { CertificatePublic } from './CertificatePublic';

describe('CertificatePublic', () => {
  const sampleData = {
    publicId: 'pub_abc123xyz',
    holderName: 'Ada Lovelace',
    title: 'Soroban Developer Certification',
    issuedAt: '2026-12-01T00:00:00Z',
  };

  it('labels publicId as "Public ID" instead of "Serial"', () => {
    render(<CertificatePublic data={sampleData} />);

    expect(screen.getByText('Public ID')).toBeInTheDocument();
    expect(screen.getByText('pub_abc123xyz')).toBeInTheDocument();
    expect(screen.queryByText(/^Serial$/i)).not.toBeInTheDocument();
  });

  it('clarifies that the public ID is not a certificate serial number', () => {
    render(<CertificatePublic data={sampleData} />);

    expect(
      screen.getByText(/not your certificate serial number/i),
    ).toBeInTheDocument();
  });
});
