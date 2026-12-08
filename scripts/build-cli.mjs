import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const version = (env.INFIARXIV_VERSION || pkg.version || "").trim();
if (!version) throw new Error("Missing version in package.json or INFIARXIV_VERSION");
if (/\s|['"]/.test(version)) throw new Error("Invalid version for ldflags: " + version);
const [hostOS, hostArch] = execFileSync("go", ["env", "GOHOSTOS", "GOHOSTARCH"], { encoding: "utf8" }).trim().split(/\s+/);
const os = env.INFIARXIV_TARGET_GOOS || env.GOOS || hostOS;
const arch = env.INFIARXIV_TARGET_GOARCH || env.GOARCH || (os === "darwin" ? "universal" : hostArch);
const targets = os === "darwin" && arch === "universal" ? ["arm64", "amd64"] : [arch];
const supported = execFileSync("go", ["tool", "dist", "list"], { encoding: "utf8" }).split(/\s+/);
for (const target of targets) {
  if (!supported.includes(os + "/" + target)) throw new Error("Unsupported Go target: " + os + "/" + target);
}
// Remove the binaries previously built into the platform-independent resources.
for (const name of ["infiarxiv", "infiarxiv.exe"]) rmSync(join("resources", "bin", name), { force: true });
const ldflags = `-s -w -X main.version=${version}`;
for (const target of targets) {
  const dir = join("resources", os + "-" + target, "bin");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = os === "windows" ? "infiarxiv.exe" : "infiarxiv";
  execFileSync("go", ["build", "-ldflags", ldflags, "-o", join(dir, bin), "./cmd/infiarxiv"], {
    stdio: "inherit", env: { ...env, GOOS: os, GOARCH: target, CGO_ENABLED: "0" },
  });
}
