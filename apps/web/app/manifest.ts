import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Construct-O-Genie',
    short_name: 'COG ERP',
    description: 'ERP for commercial interior design-build contractors',
    start_url: '/',
    display: 'standalone',
    icons: [
      {
        src: '/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
      },
    ],
  };
}
