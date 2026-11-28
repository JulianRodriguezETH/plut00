/**
 * Plut00 is a static site: `next build` writes plain files to ./out, ready for any host.
 * NEXT_PUBLIC_BASE_PATH is only for hosts that serve it from a folder (https://name.github.io/plut00 -> "/plut00").
 */
const basePath = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/$/, '');

const nextConfig = {
  output: 'export',
  basePath,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
};
export default nextConfig;
