import { describe, expect, it } from "vitest";
import { formatAppVersion } from "./appversion";

type VersionCheckerModule = {
  parseSemVer(version: string): {
    version: string;
    major: number;
    minor: number;
    patch: number;
    prerelease: string;
    isPrerelease: boolean;
  };
  validateVersionConsistency(opts: {
    pkgVersion: string;
    lockVersion: string;
    lockRootVersion: string;
    configVersion: string;
    tag?: string;
  }): { version: string; tag: string; isPrerelease: boolean };
  checkRepoVersion(opts?: { rootDir?: string; tag?: string }): Promise<{
    version: string;
    tag: string;
    isPrerelease: boolean;
  }>;
};

async function loadChecker(): Promise<VersionCheckerModule> {
  return (await import("../scripts/check-version.mjs" as string)) as VersionCheckerModule;
}

describe("version SSOT", () => {
  it("matches across package.json, package-lock.json, and mygo.config.ts", async () => {
    const checker = await loadChecker();
    const res = await checker.checkRepoVersion();
    expect(res.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    expect(res.tag).toBe(`v${res.version}`);

    const withMatchingTag = await checker.checkRepoVersion({ tag: res.tag });
    expect(withMatchingTag).toEqual(res);

    await expect(checker.checkRepoVersion({ tag: "v999.999.999" })).rejects.toThrow(/tag mismatch/i);
  });

  it("validates SemVer and detects prerelease suffixes", async () => {
    const { parseSemVer } = await loadChecker();
    expect(parseSemVer("0.1.0")).toMatchObject({ version: "0.1.0", major: 0, minor: 1, patch: 0, isPrerelease: false });
    expect(parseSemVer("1.2.3-rc.1")).toMatchObject({
      version: "1.2.3-rc.1",
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: "rc.1",
      isPrerelease: true,
    });

    for (const bad of ["", "  ", "v0.1.0", "01.0.0", "0.1", "0.1.0+build.1", "0.1.0-"]) {
      expect(() => parseSemVer(bad), `expected ${JSON.stringify(bad)} to fail`).toThrow();
    }
  });

  it("rejects version drift across files and release tags", async () => {
    const { validateVersionConsistency } = await loadChecker();

    expect(
      validateVersionConsistency({
        pkgVersion: "0.2.0-rc.1",
        lockVersion: "0.2.0-rc.1",
        lockRootVersion: "0.2.0-rc.1",
        configVersion: "0.2.0-rc.1",
        tag: "v0.2.0-rc.1",
      }),
    ).toEqual({ version: "0.2.0-rc.1", tag: "v0.2.0-rc.1", isPrerelease: true });

    expect(() =>
      validateVersionConsistency({
        pkgVersion: "0.2.0",
        lockVersion: "0.1.0",
        lockRootVersion: "0.2.0",
        configVersion: "0.2.0",
      }),
    ).toThrow(/package-lock\.json top-level version/);

    expect(() =>
      validateVersionConsistency({
        pkgVersion: "0.2.0",
        lockVersion: "0.2.0",
        lockRootVersion: "0.1.0",
        configVersion: "0.2.0",
      }),
    ).toThrow(/packages\[""\]\.version/);

    expect(() =>
      validateVersionConsistency({
        pkgVersion: "0.2.0",
        lockVersion: "0.2.0",
        lockRootVersion: "0.2.0",
        configVersion: "0.1.0",
      }),
    ).toThrow(/mygo\.config\.ts/);

    expect(() =>
      validateVersionConsistency({
        pkgVersion: "0.2.0",
        lockVersion: "0.2.0",
        lockRootVersion: "0.2.0",
        configVersion: "0.2.0",
        tag: "v0.1.0",
      }),
    ).toThrow(/Release tag mismatch/);

    expect(() =>
      validateVersionConsistency({
        pkgVersion: "0.2.0",
        lockVersion: "0.2.0",
        lockRootVersion: "0.2.0",
        configVersion: "0.2.0",
        tag: "0.2.0",
      }),
    ).toThrow(/Release tag mismatch/);
  });
});

describe("formatAppVersion", () => {
  it("formats packaged versions and falls back cleanly in dev mode", () => {
    expect(formatAppVersion("0.1.0")).toBe("InfiArxiv v0.1.0");
    expect(formatAppVersion("v0.1.0")).toBe("InfiArxiv v0.1.0");
    expect(formatAppVersion(" 0.2.0-rc.1 ")).toBe("InfiArxiv v0.2.0-rc.1");
    expect(formatAppVersion("")).toBe("InfiArxiv 开发版");
    expect(formatAppVersion("   ")).toBe("InfiArxiv 开发版");
  });
});
