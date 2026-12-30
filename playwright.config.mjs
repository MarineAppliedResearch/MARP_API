/**
 * Playwright for the platform-level walkthroughs.
 *
 * The walkthrough project lives here, and the annotation workstation's browser tests (#418). The API's own suite is Jest against a real
 * database, and each frontend application carries its own Playwright config -- see
 * frontend/apps/marp-mosaic-review. This config exists so the *site* can be filmed:
 * the entry page, signing in, and the dashboard, which no single application owns.
 *
 * It does not start the server. These walkthroughs run against a real MARP with a real
 * database and a real account, so `npm run dev` has to be up already -- and if it is not,
 * failing to connect is the honest outcome rather than booting something half-configured.
 */
export default {
  testDir: './tests/walkthrough',
  outputDir: './test-results',
  timeout: 240_000,
  expect: { timeout: 15_000 },
  reporter: 'line',
  projects: [
    /* The annotation workstation's browser tests (#418): Start work, the video, the picker, the
       data screen and the Dive map, against a server of their own on the testing database.
       Run with `npm run test:browser:annotate`, which provisions, serves and stops it. */
    {
      name: 'annotate',
      testDir: './tests/browser',
      timeout: 300_000,
      use: {
        baseURL: process.env.MARP_API_BASE || 'http://127.0.0.1:0',
        viewport: { width: 1280, height: 800 },
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        actionTimeout: 20_000,
      },
    },
    {
      name: 'walkthrough',
      use: {
        baseURL: process.env.MARP_BASE_URL || 'http://localhost:3000',
        viewport: { width: 1600, height: 900 },
        video: { mode: 'on', size: { width: 1600, height: 900 } },
        actionTimeout: 20_000,
      },
    },
  ],
};
