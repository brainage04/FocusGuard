import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const distDir = path.join(root, "dist");
const output = path.join(distDir, `${packageJson.name}-${packageJson.version}.zip`);

function ensureZip() {
  try {
    execFileSync("zip", ["--version"], { stdio: "ignore" });
  } catch {
    throw new Error("The `zip` command is required to build the Chrome Web Store package.");
  }
}

ensureZip();
fs.mkdirSync(distDir, { recursive: true });
fs.rmSync(output, { force: true });

execFileSync("zip", ["-r", output, "manifest.json", "icons", "src"], {
  cwd: root,
  stdio: "inherit"
});

console.log(`Built ${path.relative(root, output)}`);
