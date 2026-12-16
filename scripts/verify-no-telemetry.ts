import { readdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const OUT = resolve(import.meta.dirname, "../out");
const TEXT_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".html", ".css", ".json"]);
const MARKERS = [
  "analytics.openbot.run",
  "openpanel-client-id",
  "openpanel-client-secret",
  "@openpanel/web",
  "openPanelTransport",
  "newAnalyticsInstallId",
  "currentAnalyticsInstallId",
  "OPENBOT_ANALYTICS_CAPTURE_URL",
  "/v1/me/analytics",
  "v1/me/analytics",
  "/v1/me/server-usage",
  "/v1/me/activity",
  "recordAnalyticsRegion",
  "recordMobileAnalyticsRegion",
  "analyticsRegionDefault",
  "analytics_region_default",
  "readAnalyticsSetting",
  "AnalyticsPreferences.recordRegion",
  "AnalyticsPreferences.regionDefault",
  "CentralAuth.readAnalyticsSetting",
  "CentralAuth.updateAnalytics",
  "unsentAt",
  "regionDefault",
];
const INSTALL_ID = /install-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const MARKETPLACE_OPENPANEL = [
  "OpenPanel",
  "openpanel.dev",
  "plugin-openpanel",
  "openpanel-key",
  "openpanel-mcp",
  "/openpanel",
  '"openpanel"',
];

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory() ? files(join(directory, entry.name)) : Promise.resolve([join(directory, entry.name)]),
    ),
  );
  return groups.flat();
}

function openPanelHit(text: string): boolean {
  let rest = text;
  for (const token of MARKETPLACE_OPENPANEL) rest = rest.split(token).join("");
  return /\bopenpanel\b/iu.test(rest);
}

let built: string[];
try {
  built = await files(OUT);
} catch {
  process.stderr.write(`FAIL: built output not found at ${OUT}. Run "bun run build" first.\n`);
  process.exit(1);
}

const hits: string[] = [];
for (const path of built) {
  if (!TEXT_EXTENSIONS.has(extname(path)) || path.endsWith(".map")) continue;
  const text = await readFile(path, "utf8");
  const relative = path.slice(OUT.length + 1);
  for (const marker of MARKERS) {
    if (text.includes(marker)) hits.push(`${relative}: ${marker}`);
  }
  for (const id of new Set(text.match(INSTALL_ID) ?? [])) hits.push(`${relative}: ${id}`);
  if (openPanelHit(text)) hits.push(`${relative}: openpanel`);
}

if (hits.length === 0) {
  process.stdout.write("PASS: no telemetry markers in built output.\n");
  process.exit(0);
}

process.stderr.write("FAIL: telemetry markers found in built output:\n");
for (const hit of hits) process.stderr.write(`  ${hit}\n`);
process.exit(1);
