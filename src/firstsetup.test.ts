import { describe, expect, it } from "vitest";
import { autoFill, fillUses, presetFor, testModelFor, unset, usable } from "./firstsetup";
import type { AskSettings, Preset, Provider, TranslationSettings } from "./mygo";

const ds: Provider = { id: "p1", name: "DeepSeek", format: "openai", baseURL: "https://api.deepseek.com/v1/", hasKey: true };
const other: Provider = { id: "p2", name: "Mine", format: "openai", baseURL: "http://127.0.0.1:9999/v1", hasKey: false };
const presets: Preset[] = [
  { name: "Anthropic", format: "anthropic", baseURL: "https://api.anthropic.com", hint: "", model: "claude-haiku-5-5" },
  { name: "DeepSeek", format: "openai", baseURL: "https://API.deepseek.com/v1", hint: "", model: "deepseek-v4-flash" },
  { name: "Ollama", format: "openai", baseURL: "http://localhost:11434/v1", hint: "", model: "" },
];

const translation = (providerId = "", model = ""): TranslationSettings => ({
  providerId,
  model,
  thinkingMode: "auto",
  sourceLanguage: "auto",
  targetLanguage: "zh-Hans",
  batchChars: 6000,
  concurrency: 1,
  references: false,
  appendix: false,
  customPrompt: "",
});
const ask = (providerId = "", model = ""): AskSettings => ({
  providerId,
  model,
  thinkingMode: "service-default",
  answerLanguage: "",
  maxTokens: 8192,
  contextChars: 60000,
  customPrompt: "",
});
const config = (providers: Provider[], t = translation(), a = ask()) => ({ providers, translation: t, ask: a });

describe("usable", () => {
  it("needs a service that is still there and a model", () => {
    const s = config([ds]);
    expect(usable(s, "p1", "deepseek-v4-flash")).toBe(true);
    expect(usable(s, "p1", "  ")).toBe(false);
    expect(usable(s, "", "m")).toBe(false);
    expect(usable(s, "gone", "m")).toBe(false);
  });
});

describe("presetFor", () => {
  it("matches by format and address, case and trailing slash aside", () => {
    expect(presetFor(presets, ds)?.name).toBe("DeepSeek");
    expect(presetFor(presets, other)).toBeUndefined();
    expect(presetFor(presets, { format: "anthropic", baseURL: "https://api.deepseek.com/v1" })).toBeUndefined();
  });
});

describe("testModelFor", () => {
  it("starts with the translation model on this service", () => {
    expect(testModelFor(config([ds], translation("p1", "t-model"), ask("p1", "a-model")), ds, presets)).toBe("t-model");
  });
  it("then the question model on this service", () => {
    expect(testModelFor(config([ds, other], translation("p2", "t-model"), ask("p1", "a-model")), ds, presets)).toBe("a-model");
  });
  it("then the preset's recommended model", () => {
    expect(testModelFor(config([ds]), ds, presets)).toBe("deepseek-v4-flash");
  });
  it("is empty when nothing is known", () => {
    expect(testModelFor(config([other]), other, presets)).toBe("");
    expect(testModelFor(config([ds]), { ...ds, baseURL: "http://localhost:11434/v1" }, presets)).toBe("");
  });
});

describe("autoFill", () => {
  const c = { providerId: "p1", model: "deepseek-v4-flash" };
  it("fills both on first setup", () => {
    expect(autoFill(config([ds]), c)).toEqual({ translation: true, ask: true });
  });
  it("leaves what is set up alone", () => {
    expect(autoFill(config([ds, other], translation("p2", "x")), c)).toEqual({ translation: false, ask: true });
    expect(autoFill(config([ds, other], translation(), ask("p2", "y")), c)).toEqual({ translation: true, ask: false });
    expect(autoFill(config([ds, other], translation("p2", "x"), ask("p2", "y")), c)).toEqual({ translation: false, ask: false });
  });
  it("replaces settings whose service was deleted or has no model", () => {
    expect(autoFill(config([ds], translation("gone", "x"), ask("p1", "")), c)).toEqual({ translation: true, ask: true });
  });
  it("fills nothing with an unusable choice", () => {
    expect(autoFill(config([ds]), { providerId: "p1", model: " " })).toEqual({ translation: false, ask: false });
    expect(autoFill(config([ds]), { providerId: "gone", model: "m" })).toEqual({ translation: false, ask: false });
  });
});

describe("unset", () => {
  it("lists what has no usable model", () => {
    expect(unset(config([ds]))).toEqual({ translation: true, ask: true });
    expect(unset(config([ds], translation("p1", "m"), ask("gone", "m")))).toEqual({ translation: false, ask: true });
  });
});

describe("fillUses", () => {
  it("names what was filled", () => {
    expect(fillUses({ translation: true, ask: true })).toBe("翻译和提问");
    expect(fillUses({ translation: true, ask: false })).toBe("翻译");
    expect(fillUses({ translation: false, ask: true })).toBe("提问");
    expect(fillUses({ translation: false, ask: false })).toBe("");
  });
});
