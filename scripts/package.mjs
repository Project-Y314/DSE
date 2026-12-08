/**
 * Creates store-ready ZIP archives from dist/chromium and dist/firefox.
 * The manifest.json sits at the archive root, as both stores require.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import archiver from "archiver";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = packageJson.version;
const releaseDir = join(root, "release");
mkdirSync(releaseDir, { recursive: true });

function zipDirectory(sourceDir, outputPath) {
  return new Promise((resolve, reject) => {
    if (!existsSync(join(sourceDir, "manifest.json"))) {
      reject(new Error(`Missing build at ${sourceDir}. Run npm run build first.`));
      return;
    }

    const output = createWriteStream(outputPath);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", () => resolve(outputPath));
    output.on("error", reject);
    archive.on("warning", (error) => {
      if (error.code === "ENOENT") console.warn(error.message);
      else reject(error);
    });
    archive.on("error", reject);

    archive.pipe(output);
    archive.directory(sourceDir, false);
    void archive.finalize();
  });
}

for (const browser of ["chromium", "firefox"]) {
  const output = join(releaseDir, `dualsub-${browser}-v${version}.zip`);
  const result = await zipDirectory(join(root, "dist", browser), output);
  console.log(`✅ ${result}`);
}
