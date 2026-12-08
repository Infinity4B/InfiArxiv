/** formatAppVersion formats the app version label shown in the settings dialog. */
export function formatAppVersion(version: string): string {
  const v = version.trim();
  if (!v) return "InfiArxiv 开发版";
  return `InfiArxiv v${v.replace(/^v/, "")}`;
}
