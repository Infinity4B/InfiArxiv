import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Strict SemVer 2.0.0 without leading "v" or build metadata ("+"), supporting
// optional pre-release identifiers such as "0.1.0-rc.1".
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

/**
 * Validates and parses a SemVer version string.
 * @param {string} version
 */
export function parseSemVer(version) {
  if (typeof version !== "string" || version.trim() === "") {
    throw new Error("Version must be a non-empty SemVer string");
  }
  const m = SEMVER_RE.exec(version);
  if (!m) {
    throw new Error(`Invalid SemVer version: "${version}" (expected e.g. "0.1.0" or "0.1.0-rc.1")`);
  }
  return {
    version,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? "",
    isPrerelease: Boolean(m[4]),
  };
}

/**
 * Verifies that package.json, package-lock.json (top-level and root package ""),
 * mygo.config.ts, and an optional git release tag all agree on the same SemVer.
 */
export function validateVersionConsistency({ pkgVersion, lockVersion, lockRootVersion, configVersion, tag = "" }) {
  const parsed = parseSemVer(pkgVersion);
  const expected = parsed.version;

  if (lockVersion !== expected) {
    throw new Error(
      `Version mismatch: package-lock.json top-level version (${JSON.stringify(lockVersion)}) !== package.json version (${JSON.stringify(expected)})`,
    );
  }
  if (lockRootVersion !== expected) {
    throw new Error(
      `Version mismatch: package-lock.json packages[""].version (${JSON.stringify(lockRootVersion)}) !== package.json version (${JSON.stringify(expected)})`,
    );
  }
  if (configVersion !== expected) {
    throw new Error(
      `Version mismatch: mygo.config.ts evaluated version (${JSON.stringify(configVersion)}) !== package.json version (${JSON.stringify(expected)})`,
    );
  }

  const expectedTag = `v${expected}`;
  const trimmedTag = typeof tag === "string" ? tag.trim() : "";
  if (trimmedTag !== "" && trimmedTag !== expectedTag) {
    throw new Error(
      `Release tag mismatch: tag (${JSON.stringify(trimmedTag)}) !== expected (${JSON.stringify(expectedTag)})`,
    );
  }

  return {
    version: expected,
    tag: expectedTag,
    isPrerelease: parsed.isPrerelease,
  };
}

/**
 * Dynamically imports mygo.config.ts and returns its evaluated version string.
 * @param {string} rootDir
 */
export async function loadMygoConfigVersion(rootDir) {
  const configPath = resolve(rootDir, "mygo.config.ts");
  const mod = await import(`${pathToFileURL(configPath).href}?v=${Date.now()}-${Math.random()}`);
  let cfg = await mod.default;
  if (typeof cfg === "function") {
    cfg = await cfg({ command: "build" });
  }
  if (!cfg || typeof cfg !== "object") {
    throw new Error("mygo.config.ts default export is not a config object");
  }
  return cfg.version;
}

/**
 * Reads version metadata from the repository at rootDir and checks consistency.
 */
export async function checkRepoVersion({ rootDir = resolve(fileURLToPath(new URL("..", import.meta.url))), tag = "" } = {}) {
  const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(resolve(rootDir, "package-lock.json"), "utf8"));
  const configVersion = await loadMygoConfigVersion(rootDir);
  return validateVersionConsistency({
    pkgVersion: pkg.version,
    lockVersion: lock.version,
    lockRootVersion: lock.packages?.[""]?.version,
    configVersion,
    tag,
  });
}

function parseCLIArgs(argv) {
  const opts = { tag: "", githubOutput: "", rootDir: undefined, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      if (i + 1 >= argv.length) throw new Error("--tag requires a value");
      opts.tag = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      opts.tag = arg.slice("--tag=".length);
    } else if (arg === "--github-output") {
      if (i + 1 >= argv.length) throw new Error("--github-output requires a value");
      opts.githubOutput = argv[++i];
    } else if (arg.startsWith("--github-output=")) {
      opts.githubOutput = arg.slice("--github-output=".length);
    } else if (arg === "--root") {
      if (i + 1 >= argv.length) throw new Error("--root requires a value");
      opts.rootDir = resolve(argv[++i]);
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCLIArgs(process.argv.slice(2));
    const result = await checkRepoVersion({ rootDir: opts.rootDir, tag: opts.tag });
    if (opts.githubOutput) {
      appendFileSync(
        opts.githubOutput,
        `version=${result.version}\ntag=${result.tag}\nis_prerelease=${result.isPrerelease}\n`,
        "utf8",
      );
    }
    if (opts.json) {
      console.log(JSON.stringify(result));
    } else {
      console.log(`Version OK: ${result.version} (tag=${result.tag}, prerelease=${result.isPrerelease})`);
    }
  } catch (err) {
    console.error(`Version check failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
