/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Loads src/instrumentation.ts (error monitoring) at server start.
    instrumentationHook: true,
  },
  async redirects() {
    return [
      {
        source: "/home",
        destination: "/",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
