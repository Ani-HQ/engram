#ifndef EDITH_MOBILE_H
#define EDITH_MOBILE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    EDITH_OK = 0,
    EDITH_ERR_NULL = 1,
    EDITH_ERR_INVALID_ARG = 2,
    EDITH_ERR_PROTO = 3,
    EDITH_ERR_PANIC = 4,
    EDITH_ERR_BUFFER_TOO_SMALL = 5
};

enum {
    EDITH_RICH_MOBILE = 0,
    EDITH_EPAPER_296X128 = 1
};

/**
 * All inputs are borrowed for one call. Supply non-null, aligned, live
 * pointers even for zero-length inputs. Outputs must be writable, distinct
 * from each other and from inputs, and must not already own resources.
 * Only consume outputs on EDITH_OK. Serialize calls per handle, including
 * destruction. Pass each handle to its matching free exactly once.
 *
 * JSON is length-delimited UTF-8 in edith-proto's serde format (no NUL
 * terminator). Each JSON input is limited to 384 KiB. Use decimal strings
 * for 64-bit values outside the exact integer range of your JSON decoder.
 */
typedef struct EdithBytes {
    uint8_t *ptr;
    size_t len;
    size_t cap;
} EdithBytes;

typedef struct EdithNoiseInitiator EdithNoiseInitiator;
typedef struct EdithTransport EdithTransport;

/** Current C ABI version (1). Returns 0 on panic. */
uint32_t edith_abi_version(void);
/** Static, non-null NUL-terminated diagnostic. Do not free it. */
const char *edith_error_message(int32_t code);
/** Maximum BLE application payload after headers. Zero if none or on panic. */
size_t edith_ble_payload_limit(uint16_t att_mtu);

/** Accepts nonnegative whole milliseconds through 2^53 - 1.
 * Zero interaction time produces zero for both metrics. */
int32_t edith_compute_fan_out(double mean_neglect_ms, double mean_interaction_ms,
                             double *out_fan_out, double *out_demand);

/** DecisionGate JSON to compact JSON including is_truncated and
 * allow_device_approve. Never offer approval when the latter is false. */
int32_t edith_project_gate_for_epaper(const uint8_t *gate_json, size_t gate_json_len,
                                      EdithBytes *out_json);
/** OperationSpec JSON to the canonical digest. Reserve 32 writable bytes. */
int32_t edith_compute_operation_digest(const uint8_t *op_json, size_t op_json_len,
                                       uint8_t out_digest32[32]);
/** Canonical bytes to sign. Context fields are host_ed25519_pub (32-byte
 * array), boot_epoch, session_id and session_epoch. Use SignedGateDecision
 * JSON with a fresh random nonce and a 64-byte placeholder for signature.bytes.
 * The signature is excluded from the result. */
int32_t edith_gate_signing_bytes(const uint8_t *ctx_json, size_t ctx_json_len,
                                 const uint8_t *decision_json, size_t decision_json_len,
                                 EdithBytes *out_bytes);
/** Normalize a raw P-256 r || s signature. Both buffers must hold 64 bytes. */
int32_t edith_normalize_p256_low_s(const uint8_t sig64[64], uint8_t out_sig64[64]);

/** Start fresh IK with a paired 32-byte controller X25519 secret and pinned
 * 32-byte host public key. The caller retains and clears its secret.
 * Send the returned 96-byte message 1 as-is, with no commands. */
int32_t edith_noise_initiator_start(const uint8_t *secret, size_t secret_len,
                                    const uint8_t *host, size_t host_len,
                                    EdithNoiseInitiator **out_init, EdithBytes *out_msg1);
/** Authenticate the 48-byte response once. Always free init separately,
 * including after failure. Send a first encrypted frame to confirm. */
int32_t edith_noise_initiator_finish(EdithNoiseInitiator *init,
                                     const uint8_t *msg2, size_t msg2_len,
                                     EdithTransport **out_transport);
/** Release a pending or finished initiator. */
int32_t edith_noise_initiator_free(EdithNoiseInitiator *init);
/** Encrypt at most 65,519 bytes. Result includes counter and authentication tag. */
int32_t edith_transport_encrypt(EdithTransport *transport, const uint8_t *plaintext,
                                size_t plaintext_len, EdithBytes *out_frame);
/** Authenticate and decrypt one transport frame, rejecting replays. */
int32_t edith_transport_decrypt(EdithTransport *transport, const uint8_t *frame,
                                size_t frame_len, EdithBytes *out_plaintext);
/** Release the transport and its keys. Reconnecting requires a new handshake. */
int32_t edith_transport_free(EdithTransport *transport);

/** Encode Envelope JSON to a complete plaintext wire frame for profile 0 or 1. */
int32_t edith_encode_envelope(const uint8_t *json, size_t json_len, uint8_t profile,
                              EdithBytes *out_frame);
/** Decode an authenticated plaintext frame for profile 0 or 1. An unknown,
 * correctly framed message type returns the four JSON bytes "null". */
int32_t edith_decode_envelope(const uint8_t *frame, size_t frame_len, uint8_t profile,
                              EdithBytes *out_json);

/** Release each owned buffer exactly once, by value, with all fields intact.
 * The all-zero empty buffer is also accepted. Never call libc free on ptr. */
int32_t edith_bytes_free(EdithBytes buf);

#ifdef __cplusplus
}
#endif
#endif
