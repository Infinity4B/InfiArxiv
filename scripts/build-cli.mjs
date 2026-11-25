import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const outDir = join("resources", "bin");
mkdirSync(outDir, { recursive: true });
const bin = process.platform === "win32" ? "infiarxiv.exe" : "infiarxiv";
execFileSync("go", ["build", "-o", join(outDir, bin), "./cmd/infiarxiv"], { stdio: "inherit" });
