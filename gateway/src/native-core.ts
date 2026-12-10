import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CString, dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { redactSecrets as tsRedactSecrets } from "./redact";
import { pageMatchesSpheres as tsPageMatchesSpheres } from "./connection-scopes";

interface NativeCoreSymbols {
  engram_redact_secrets: (buf: Pointer, len: number) => Pointer | null;
  engram_validate_webhook_url: (buf: Pointer, len: number) => Pointer | null;
  engram_validate_engram_endpoint: (buf: Pointer, len: number) => Pointer | null;
  engram_page_matches_spheres: (buf: Pointer, len: number) => number;
  engram_merge_canvas_crdt: (buf: Pointer, len: number) => Pointer | null;
  engram_pack_wire_budget: (buf: Pointer, len: number) => Pointer | null;
  engram_evaluate_conformal_scope: (buf: Pointer, len: number) => Pointer | null;
  engram_rank_memory_graph: (buf: Pointer, len: number) => Pointer | null;
  engram_pack_submodular_recall: (buf: Pointer, len: number) => Pointer | null;
  engram_free_string: (p: Pointer) => void;
}

const encoder = new TextEncoder();
let loaded: NativeCoreSymbols | null | undefined;

function libFilename(): string {
  if (process.platform === "darwin") return "libengram_core_ffi.dylib";
  if (process.platform === "win32") return "engram_core_ffi.dll";
  return "libengram_core_ffi.so";
}

function resolveNativePath(): string | null {
  if (process.env.ENGRAM_NATIVE_CORE_PATH && existsSync(process.env.ENGRAM_NATIVE_CORE_PATH)) {
    return process.env.ENGRAM_NATIVE_CORE_PATH;
  }
  const root = resolve(import.meta.dir, "../..");
  const filename = libFilename();
  for (const candidate of [
    resolve(root, "target/release", filename),
    resolve(root, "target/debug", filename),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function loadNative(): NativeCoreSymbols | null {
  if (loaded !== undefined) return loaded;
  const libPath = resolveNativePath();
  if (!libPath) {
    loaded = null;
    return null;
  }
  try {
    const lib = dlopen(libPath, {
      engram_redact_secrets: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_validate_webhook_url: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_validate_engram_endpoint: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_page_matches_spheres: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
      engram_merge_canvas_crdt: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_pack_wire_budget: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_evaluate_conformal_scope: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_rank_memory_graph: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_pack_submodular_recall: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr },
      engram_free_string: { args: [FFIType.ptr], returns: FFIType.void },
    });
    loaded = lib.symbols as unknown as NativeCoreSymbols;
    return loaded;
  } catch {
    loaded = null;
    return null;
  }
}

function callStringFn(fn: (buf: Pointer, len: number) => Pointer | null, free: (p: Pointer) => void, input: string): string | null {
  const bytes = encoder.encode(input);
  // Ensure non-empty backing buffer for bun:ffi ptr() even when input is "".
  const backing = bytes.length ? bytes : new Uint8Array(1);
  const outPtr = fn(ptr(backing), bytes.length);
  if (!outPtr) return null;
  try {
    return new CString(outPtr).toString();
  } finally {
    free(outPtr);
  }
}

export function isNativeCoreLoaded(): boolean {
  return loadNative() !== null;
}

export function nativeRedactSecrets(text: string): string {
  const native = loadNative();
  if (!native) return tsRedactSecrets(text);
  return callStringFn(native.engram_redact_secrets, native.engram_free_string, text) ?? tsRedactSecrets(text);
}

export function nativeValidateWebhookUrl(url: string): { ok: true; url: string } | { ok: false; error: string } | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(native.engram_validate_webhook_url, native.engram_free_string, url);
  return raw ? JSON.parse(raw) : null;
}

export function nativeValidateEngramEndpoint(url: string): { ok: true; url: string } | { ok: false; error: string } | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(native.engram_validate_engram_endpoint, native.engram_free_string, url);
  return raw ? JSON.parse(raw) : null;
}

export function nativePageMatchesSpheres(
  input: { slug?: string | null; tags?: string[] | null; sphere?: string | null },
  granted: readonly string[],
): boolean {
  const native = loadNative();
  if (!native) return tsPageMatchesSpheres(input, granted);
  const payload = JSON.stringify({
    slug: input.slug ?? null,
    tags: input.tags ?? null,
    sphere: input.sphere ?? null,
    granted: [...granted],
  });
  const bytes = encoder.encode(payload);
  const res = native.engram_page_matches_spheres(ptr(bytes), bytes.length);
  if (res === -1) return tsPageMatchesSpheres(input, granted);
  return res === 1;
}

export function nativeMergeCanvasCrdt<T = Record<string, unknown>>(a: T, b: T): T | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(native.engram_merge_canvas_crdt, native.engram_free_string, JSON.stringify({ a, b }));
  return raw ? JSON.parse(raw) as T : null;
}

export function nativePackWireBudget<T = Record<string, unknown>>(
  candidates: Array<{ id: string; topic: string; score: number; payload: string }>,
  budgetBytes: number,
): T | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(
    native.engram_pack_wire_budget,
    native.engram_free_string,
    JSON.stringify({ candidates, budget_bytes: budgetBytes }),
  );
  return raw ? JSON.parse(raw) as T : null;
}

export function nativeEvaluateConformalScope<T = Record<string, unknown>>(input: {
  text: string;
  topic?: string | null;
  explicit_sphere?: string | null;
  tainted?: boolean;
  taint_overlap?: boolean;
  alpha?: number;
  calibration_scores?: number[];
}): T | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(
    native.engram_evaluate_conformal_scope,
    native.engram_free_string,
    JSON.stringify({
      text: input.text,
      topic: input.topic ?? null,
      explicit_sphere: input.explicit_sphere ?? null,
      tainted: Boolean(input.tainted),
      taint_overlap: Boolean(input.taint_overlap),
      ...(input.alpha !== undefined ? { alpha: input.alpha } : {}),
      calibration_scores: input.calibration_scores ?? [],
    }),
  );
  return raw ? JSON.parse(raw) as T : null;
}

export function nativeRankMemoryGraph<T = Record<string, unknown>>(input: unknown): T | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(
    native.engram_rank_memory_graph,
    native.engram_free_string,
    JSON.stringify(input),
  );
  return raw ? JSON.parse(raw) as T : null;
}

export function nativePackSubmodularRecall<T = Record<string, unknown>>(input: unknown): T | null {
  const native = loadNative();
  if (!native) return null;
  const raw = callStringFn(
    native.engram_pack_submodular_recall,
    native.engram_free_string,
    JSON.stringify(input),
  );
  return raw ? JSON.parse(raw) as T : null;
}
