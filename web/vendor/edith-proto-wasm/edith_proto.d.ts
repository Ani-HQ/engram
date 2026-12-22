/* tslint:disable */
/* eslint-disable */

/**
 * Prepare a single WebCrypto signature from an authenticated gate frame.
 * The caller supplies the pinned Ed25519 host identity from pairing.
 */
export class WasmGateDecision {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Consume the challenge and return SignedGateDecision JSON for Decide
     * or ClearTaint. WebCrypto ECDSA must use SHA-256 and raw r || s.
     */
    finish(signature: Uint8Array | number[]): string;
    constructor(frame_hex: string, host_public: Uint8Array | number[], device_id: Uint8Array | number[], decision_json: string, algorithm: string);
    signing_bytes(): Uint8Array;
}

/**
 * Keep the paired X25519 key in this object across reconnects. Signing
 * keys remain in WebCrypto. Call free() when the device disconnects.
 */
export class WasmNoiseInitiator {
    free(): void;
    [Symbol.dispose](): void;
    decrypt(frame: Uint8Array | number[]): Uint8Array;
    encrypt(plaintext: Uint8Array | number[]): Uint8Array;
    /**
     * After authenticating message 2, send a first encrypted transport
     * frame (e.g. ResumeFrom) to let the host commit the live session.
     */
    finish(response: Uint8Array | number[]): void;
    /**
     * Import an existing controller's X25519 static secret, never a nonce.
     */
    static from_static_secret(secret: Uint8Array | number[]): WasmNoiseInitiator;
    /**
     * Generate a local static key for a new pairing.
     */
    constructor();
    /**
     * Returns the empty-payload IK message 1 for the pinned host.
     */
    start(host_public: Uint8Array | number[]): Uint8Array;
    static_public_key(): Uint8Array;
}

/**
 * Bounded multi-chunk terminal snapshot assembler for browser consoles.
 * Feed each decoded `SnapshotChunk` as JSON; returns `TerminalPatch` JSON once complete.
 */
export class WasmSnapshotAssembler {
    free(): void;
    [Symbol.dispose](): void;
    clear(): void;
    discard(snapshot_id_str: string): void;
    constructor(max_concurrent?: number | null, max_bytes?: number | null);
    push_chunk_json(chunk_json: string): string | undefined;
}

export function compute_fan_out_json(mean_neglect_ms: number, mean_interaction_ms: number): string;

export function compute_op_digest_hex(operation_json: string): string;

/**
 * An unknown message type returns the JSON literal null.
 */
export function decode_envelope_json(frame_hex: string, display_profile?: string | null): string;

export function derive_routing_id_hex(pairing_secret_hex: string): string;

/**
 * Optional display profile is RichMobile or Epaper296x128.
 */
export function encode_envelope_hex(envelope_json: string, display_profile?: string | null): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_wasmgatedecision_free: (a: number, b: number) => void;
    readonly __wbg_wasmnoiseinitiator_free: (a: number, b: number) => void;
    readonly __wbg_wasmsnapshotassembler_free: (a: number, b: number) => void;
    readonly compute_fan_out_json: (a: number, b: number, c: number) => void;
    readonly compute_op_digest_hex: (a: number, b: number, c: number) => void;
    readonly decode_envelope_json: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly derive_routing_id_hex: (a: number, b: number, c: number) => void;
    readonly encode_envelope_hex: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmgatedecision_finish: (a: number, b: number, c: number, d: number) => void;
    readonly wasmgatedecision_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
    readonly wasmgatedecision_signing_bytes: (a: number, b: number) => void;
    readonly wasmnoiseinitiator_decrypt: (a: number, b: number, c: number, d: number) => void;
    readonly wasmnoiseinitiator_encrypt: (a: number, b: number, c: number, d: number) => void;
    readonly wasmnoiseinitiator_finish: (a: number, b: number, c: number, d: number) => void;
    readonly wasmnoiseinitiator_from_static_secret: (a: number, b: number, c: number) => void;
    readonly wasmnoiseinitiator_new: (a: number) => void;
    readonly wasmnoiseinitiator_start: (a: number, b: number, c: number, d: number) => void;
    readonly wasmnoiseinitiator_static_public_key: (a: number, b: number) => void;
    readonly wasmsnapshotassembler_clear: (a: number) => void;
    readonly wasmsnapshotassembler_discard: (a: number, b: number, c: number, d: number) => void;
    readonly wasmsnapshotassembler_new: (a: number, b: number) => number;
    readonly wasmsnapshotassembler_push_chunk_json: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_export2: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export5: (a: number, b: number) => number;
    readonly __wbindgen_export6: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
