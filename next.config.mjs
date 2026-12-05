/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next.js 15 sends the page title and description late (after the first
  // HTML) to ordinary visitors and only keeps them in <head> for a list of
  // known crawlers. Next.js 14 always put them in <head> first. Carrier
  // reviewers, link previews and our own compliance-page check read the raw
  // HTML, so keep the old behaviour for every visitor.
  htmlLimitedBots: /.*/,
  // src/instrumentation.ts (error monitoring) loads at server start on its
  // own in Next.js 15; the old `instrumentationHook` switch is gone.
  experimental: {
    // Next.js 14 kept a visited dashboard page for 30 seconds, so going back
    // to it was instant. Next.js 15 dropped that to zero (a reload on every
    // click). Keep the behaviour the app has always had.
    staleTimes: { dynamic: 30 },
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
