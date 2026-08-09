import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = dirname(dirname(fileURLToPath(import.meta.url)));
const versionFile = join(projectDir, "VERSION");
const requestedVersion = process.argv[2]?.trim();
if (requestedVersion) await writeFile(versionFile, `${requestedVersion}\n`, "utf8");
const version = (await readFile(versionFile, "utf8")).trim();
const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
if (!match) throw new Error(`VERSION must use major.minor.patch format, received: ${version}`);
const [, major, minor, patch] = match;
const buildNumber = String(Number(major) * 10000 + Number(minor) * 100 + Number(patch));

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function updateJson(relativePath) {
  const path = join(projectDir, relativePath);
  if (!await exists(path)) return;
  const value = JSON.parse(await readFile(path, "utf8"));
  value.version = version;
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function replaceFile(relativePath, replacements) {
  const path = join(projectDir, relativePath);
  if (!await exists(path)) return;
  let value = await readFile(path, "utf8");
  for (const [pattern, replacement] of replacements) value = value.replace(pattern, replacement);
  await writeFile(path, value, "utf8");
}

for (const path of [
  "manifest.json",
  "package.json",
  "package-lock.json",
  "safari-project/MediaTrace/Shared (Extension)/Resources/manifest.json",
  "safari-project/MediaTrace/Shared (Extension)/Resources/Platforms/iOS/manifest.json",
  "safari-project/MediaTrace/Shared (Extension)/Resources/Platforms/macOS/manifest.json"
]) await updateJson(path);

await replaceFile("native-host/Info.plist", [
  [/(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]+(<\/string>)/, `$1${version}$2`],
  [/(<key>CFBundleVersion<\/key>\s*<string>)[^<]+(<\/string>)/, `$1${buildNumber}$2`]
]);
await replaceFile("safari-project/MediaTrace/MediaTrace.xcodeproj/project.pbxproj", [
  [/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`],
  [/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${buildNumber};`]
]);

console.log(`MediaTrace version synchronized: ${version} (build ${buildNumber})`);
