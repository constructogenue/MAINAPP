import { fileURLToPath } from 'node:url';

/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  reactStrictMode: true,
  // The image `docker/web.Dockerfile` builds for review and production sets NEXT_OUTPUT=standalone: one
  // self-contained server (`apps/<app>/server.js`) holding only the files it uses, traced from the repo root so
  // the workspace packages come with it. Unset everywhere else, so `next dev` and the gate's host build (defect
  // 20) are unchanged.
  ...(process.env['NEXT_OUTPUT'] === 'standalone'
    ? { output: 'standalone', outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)) }
    : {}),
  // The API is reached over HTTP. Apps never link service code.
  env: {
    NEXT_PUBLIC_API_URL: process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:4000',
  },
};

export default nextConfig;
