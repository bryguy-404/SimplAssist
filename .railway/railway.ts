// Railway settings for every SimplAssist service, in Railway's
// "Infrastructure as Code" format. This replaced the railway.toml files,
// which Railway is retiring.
//
// Railway does NOT read this file when it deploys. It only takes effect when
// someone runs `railway config apply`, which first shows the changes and asks
// for confirmation. Always run `railway config plan` (read-only) first.
//
// Rules for editing (see .railway/README.md):
//   - Every service in the project must stay listed here. A service that is
//     removed from this file is DELETED on the next apply.
//   - Keep each `source` line. Removing one disconnects the service from
//     GitHub.
//   - Commit pins are left out on purpose, so this file never moves a service
//     to a different commit. Releases stay a separate, deliberate step.
//   - Variables are not managed here (`managed: false`); they stay in Railway.
//
// Imported from production with `railway config pull` on 2026-11-29.
import { defineRailway, github, project, service } from "railway/iac";

const REPO = "bryguy-404/SimplAssist";
const REGION = "us-east4-eqdc4a";

export default defineRailway(() => {
  // The website and dashboard (simplassist.com).
  const web = service("SimplAssist", {
    source: github(REPO, { branch: "main" }),
    build: { buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npm start",
    healthcheck: "/api/health",
    healthcheckTimeout: 300,
    replicas: { [REGION]: 1 },
    // Carried over from the old railway.toml: retry up to 10 times after a crash.
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    domains: ["app.alphadogagency.ai", "simplassist.com", "www.simplassist.com"],
    networking: { privateNetworkEndpoint: "simplassist" },
  });

  // Redeploys automatically on every push to main.
  const scanWorker = service("simplassist-scan-worker", {
    source: github(REPO, { branch: "main", checkSuites: false }),
    build: { buildCommand: "npm exec -- tsx --version", buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npm run start:scan-worker",
    healthcheck: "/health",
    healthcheckTimeout: 300,
    replicas: { [REGION]: 1 },
    deploy: { restartPolicyType: "ALWAYS" },
  });

  // Deployed from its own release branch.
  const voiceWorker = service("simplassist-voice-worker", {
    source: github(REPO, { branch: "deploy/voice-aaa08a0" }),
    build: { buildCommand: "npx tsc --project tsconfig.voice-worker.json --noEmit", buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npm run start:voice-worker",
    healthcheck: "/health",
    healthcheckTimeout: 120,
    replicas: { [REGION]: 1 },
    deploy: { restartPolicyType: "ALWAYS" },
  });

  // No GitHub connection: released by uploading the code directly.
  const bookingAlertWorker = service("simplassist-booking-alert-worker", {
    build: { buildCommand: "npx tsc --project tsconfig.booking-alert-worker.json --noEmit", buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npm run start:booking-alert-worker",
    healthcheck: "/health",
    healthcheckTimeout: 120,
    replicas: { [REGION]: 1 },
    deploy: { restartPolicyType: "ALWAYS" },
  });

  // No GitHub connection: released by uploading the code directly.
  const reviewWorker = service("simplassist-review-worker", {
    build: { buildCommand: "npx tsc --project tsconfig.review-worker.json --noEmit", buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "npx tsx scripts/review-worker.ts",
    healthcheck: "/health",
    healthcheckTimeout: 120,
    replicas: { [REGION]: 1 },
    deploy: { restartPolicyType: "ALWAYS" },
  });

  return project("SimplAssist", {
    variables: { managed: false },
    resources: [web, scanWorker, voiceWorker, bookingAlertWorker, reviewWorker],
  });
});
