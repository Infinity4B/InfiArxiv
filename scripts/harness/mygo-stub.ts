// Minimal runtime stub for src/mygo.ts used by scripts/harness/reader-vite.config.ts.
// At runtime, only src/overlay.ts (TranslatorService, events) and src/pdfview.ts
// (LibraryService) depend on src/mygo.ts.

export const TranslatorService = {
  async paragraphs(_paperId: string, language: string) {
    const q = language ? `?lang=${encodeURIComponent(language)}` : "";
    const resp = await fetch(`/__paper/paragraphs${q}`);
    if (!resp.ok) {
      throw new Error(`Failed to load paragraphs (HTTP ${resp.status}): ${await resp.text()}`);
    }
    return resp.json();
  },
};

export const LibraryService = {
  async openExternal(_url: string): Promise<void> {
    // No-op in headless harness.
  },
};

const noopEvent = {
  on(_listener: (...args: unknown[]) => void): () => void {
    return () => {};
  },
};

export const events = new Proxy(
  {},
  {
    get() {
      return noopEvent;
    },
  },
);
