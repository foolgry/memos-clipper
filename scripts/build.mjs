import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(repoRoot, "dist");
const packageJson = JSON.parse(await readJson("package.json"));
const version = packageJson.version;
const browserName = "chrome";

const packageDir = join(distDir, browserName);
const zipPath = join(distDir, `memos-${browserName}-v${version}.zip`);

await mkdir(distDir, { recursive: true });
await rm(packageDir, { recursive: true, force: true });
await rm(zipPath, { force: true });
await mkdir(packageDir, { recursive: true });

for (const file of packageFiles()) {
  await copyFileToPackage(file, packageDir);
}

await copyIconsToPackage(packageDir);

const manifest = JSON.parse(await readJson("manifest.json"));
manifest.version = version;
await writeFile(join(packageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

execFileSync("zip", ["-qr", zipPath, "."], { cwd: packageDir, stdio: "inherit" });
console.log(`Built ${zipPath}`);

function packageFiles() {
  return [
    "README.md",
    "background/service-worker.js",
    "content/content-script.js",
    "content/content-style.css",
    "sidepanel/sidepanel.css",
    "sidepanel/sidepanel.html",
    "sidepanel/sidepanel.js",
    "vendor/defuddle/defuddle.full.js"
  ];
}

async function copyIconsToPackage(packageDir) {
  const iconSrcDir = join(repoRoot, "dist", "store-assets");
  const iconDstDir = join(packageDir, "store-assets");
  if (!existsSync(iconSrcDir)) {
    throw new Error(`Icon PNGs missing: run \`pnpm build:assets\` first to generate ${iconSrcDir}`);
  }
  await mkdir(iconDstDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const name = `icon-${size}.png`;
    await cp(join(iconSrcDir, name), join(iconDstDir, name));
  }
}

async function copyFileToPackage(file, packageDir) {
  const source = join(repoRoot, file);
  if (!existsSync(source)) {
    throw new Error(`Package file does not exist: ${file}`);
  }

  const destination = join(packageDir, file);
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination);
}

async function readJson(file) {
  return readFile(join(repoRoot, file), "utf8");
}
