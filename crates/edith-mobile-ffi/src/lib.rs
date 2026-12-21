//! Mobile controller ABI. Foreign memory stays borrowed for the duration of
//! a call. See include/edith_mobile.h for the complete ownership contract.
//! Null, alignment, size and address overflow checks cannot prove that a
//! foreign allocation is live. Callers must provide valid storage.

use std::ffi::c_char;
use std::panic::{UnwindSafe, catch_unwind};
use std::ptr::{self, NonNull};
use std::slice;

use edith_proto as proto;
use serde::{Deserialize, de::DeserializeOwned};
use zeroize::{Zeroize, Zeroizing};

pub const EDITH_OK: i32 = 0;
pub const EDITH_ERR_NULL: i32 = 1;
pub const EDITH_ERR_INVALID_ARG: i32 = 2;
pub const EDITH_ERR_PROTO: i32 = 3;
pub const EDITH_ERR_PANIC: i32 = 4;
pub const EDITH_ERR_BUFFER_TOO_SMALL: i32 = 5;

// Same expansion budget as the WASM API for byte arrays and escaped UTF-8.
const MAX_JSON_BYTES: usize = 8 * proto::MAX_RICH_FRAME_BYTES;
type ResultCode<T> = Result<T, i32>;

fn status(f: impl FnOnce() -> ResultCode<()> + UnwindSafe) -> i32 {
    match catch_unwind(f) {
        Ok(Ok(())) => EDITH_OK,
        Ok(Err(code)) => code,
        Err(_) => EDITH_ERR_PANIC,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn edith_abi_version() -> u32 {
    catch_unwind(|| 1).unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn edith_error_message(code: i32) -> *const c_char {
    catch_unwind(|| match code {
        EDITH_OK => c"success",
        EDITH_ERR_NULL => c"null pointer",
        EDITH_ERR_INVALID_ARG => c"invalid argument",
        EDITH_ERR_PROTO => c"protocol error",
        EDITH_ERR_PANIC => c"internal panic",
        EDITH_ERR_BUFFER_TOO_SMALL => c"buffer too small",
        _ => c"unknown error",
    })
    .unwrap_or(c"internal panic")
    .as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn edith_ble_payload_limit(att_mtu: u16) -> usize {
    catch_unwind(|| proto::ble_payload_limit(att_mtu)).unwrap_or(0)
}

fn checked<T>(ptr: *mut T) -> ResultCode<NonNull<T>> {
    let p = NonNull::new(ptr).ok_or(EDITH_ERR_NULL)?;
    if !ptr.is_aligned() || ptr.addr().checked_add(size_of::<T>()).is_none() {
        return Err(EDITH_ERR_INVALID_ARG);
    }
    Ok(p)
}

fn outputs<A, B>(a: *mut A, b: *mut B) -> ResultCode<(NonNull<A>, NonNull<B>)> {
    let pair = (checked(a)?, checked(b)?);
    // checked() has already ruled out overflow of both end addresses.
    if a.addr() < b.addr() + size_of::<B>() && b.addr() < a.addr() + size_of::<A>() {
        return Err(EDITH_ERR_INVALID_ARG);
    }
    Ok(pair)
}

// SAFETY: the caller guarantees a contiguous readable allocation, unchanged
// for the borrow. All lengths are checked before constructing the slice.
unsafe fn input<'a>(ptr: *const u8, len: usize, max: usize) -> ResultCode<&'a [u8]> {
    if ptr.is_null() {
        return Err(EDITH_ERR_NULL);
    }
    if len > max || len > isize::MAX as usize || ptr.addr().checked_add(len).is_none() {
        return Err(EDITH_ERR_INVALID_ARG);
    }
    Ok(unsafe { slice::from_raw_parts(ptr, len) })
}

unsafe fn json<T: DeserializeOwned>(ptr: *const u8, len: usize) -> ResultCode<T> {
    let bytes = unsafe { input(ptr, len, MAX_JSON_BYTES)? };
    let text = str::from_utf8(bytes).map_err(|_| EDITH_ERR_INVALID_ARG)?;
    serde_json::from_str(text).map_err(|_| EDITH_ERR_PROTO)
}

#[repr(C)]
#[derive(Default)]
pub struct EdithBytes {
    pub ptr: *mut u8,
    pub len: usize,
    pub cap: usize,
}

impl From<Vec<u8>> for EdithBytes {
    fn from(bytes: Vec<u8>) -> Self {
        let (ptr, len, cap) = bytes.into_raw_parts();
        Self { ptr, len, cap }
    }
}

// Validate the output slot before doing any work that consumes state.
// Commit ownership only after the last fallible operation.
unsafe fn output(
    out: *mut EdithBytes,
    make: impl FnOnce() -> ResultCode<Vec<u8>>,
) -> ResultCode<()> {
    let out = checked(out)?;
    unsafe { out.write(EdithBytes::default()) };
    let value = make()?;
    unsafe { out.write(value.into()) };
    Ok(())
}

/// # Safety
/// Pass an intact, still-owned result exactly once, or the all-zero value.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_bytes_free(buf: EdithBytes) -> i32 {
    status(|| {
        if buf.ptr.is_null() {
            return if buf.len == 0 && buf.cap == 0 {
                Ok(())
            } else {
                Err(EDITH_ERR_NULL)
            };
        }
        if buf.len > buf.cap
            || buf.cap > isize::MAX as usize
            || buf.ptr.addr().checked_add(buf.cap).is_none()
        {
            return Err(EDITH_ERR_INVALID_ARG);
        }
        // SAFETY: ownership of the original Vec allocation is returned by value.
        let mut bytes = unsafe { Vec::from_raw_parts(buf.ptr, buf.len, buf.cap) };
        bytes.zeroize();
        Ok(())
    })
}

/// # Safety
/// Both output pointers must be distinct writable doubles.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_compute_fan_out(
    mean_neglect_ms: f64,
    mean_interaction_ms: f64,
    out_fan_out: *mut f64,
    out_demand: *mut f64,
) -> i32 {
    status(|| {
        let (fan, demand) = outputs(out_fan_out, out_demand)?;
        // Match the WASM adapter's exact integer conversion to protocol u64.
        let millis = |v: f64| {
            if (0.0..=9_007_199_254_740_991.0).contains(&v) && v.fract() == 0.0 {
                Ok(v as u64)
            } else {
                Err(EDITH_ERR_INVALID_ARG)
            }
        };
        let result = proto::compute_fan_out(millis(mean_neglect_ms)?, millis(mean_interaction_ms)?);
        unsafe {
            fan.write(result.fan_out);
            demand.write(result.attention_demand);
        }
        Ok(())
    })
}

/// # Safety
/// Supply a readable JSON span and a separate writable output slot.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_project_gate_for_epaper(
    gate_json: *const u8,
    gate_json_len: usize,
    out_json: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        output(out_json, || {
            let gate = json(gate_json, gate_json_len)?;
            let view = proto::project_gate_for_epaper(&gate);
            // CompactGateView is a display type, not a serde wire type.
            serde_json::to_vec(&serde_json::json!({
                "summary": view.summary,
                "kind": view.kind,
                "taint": view.taint,
                "is_truncated": view.is_truncated,
                "allow_device_approve": view.allow_device_approve,
            }))
            .map_err(|_| EDITH_ERR_PROTO)
        })
    })
}

/// # Safety
/// Supply a readable JSON span and 32 writable bytes for the result.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_compute_operation_digest(
    op_json: *const u8,
    op_json_len: usize,
    out_digest32: *mut u8,
) -> i32 {
    status(|| {
        let out = checked(out_digest32.cast::<[u8; 32]>())?;
        let op: proto::OperationSpec = unsafe { json(op_json, op_json_len)? };
        let mut seen = std::collections::HashSet::with_capacity(op.env_delta.len());
        if op.env_delta.iter().any(|(k, _)| !seen.insert(k.as_str())) {
            return Err(EDITH_ERR_PROTO);
        }
        unsafe { out.write(proto::compute_operation_digest(&op)) };
        Ok(())
    })
}

// GateContext borrows its fields and has no JSON codec. Accept both epoch
// forms supported by the protocol's private wire::decimal adapter.
#[derive(Deserialize)]
struct Context {
    host_ed25519_pub: [u8; 32],
    #[serde(deserialize_with = "epoch")]
    boot_epoch: u64,
    session_id: String,
    #[serde(deserialize_with = "epoch")]
    session_epoch: u64,
}

fn epoch<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Epoch {
        Number(u64),
        Text(String),
    }
    match Epoch::deserialize(d)? {
        Epoch::Number(n) => Ok(n),
        Epoch::Text(s) => s.parse().map_err(serde::de::Error::custom),
    }
}

/// # Safety
/// Supply two readable JSON spans and a separate writable output slot.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_gate_signing_bytes(
    ctx_json: *const u8,
    ctx_json_len: usize,
    decision_json: *const u8,
    decision_json_len: usize,
    out_bytes: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        output(out_bytes, || {
            let ctx: Context = json(ctx_json, ctx_json_len)?;
            let decision: proto::SignedGateDecision = json(decision_json, decision_json_len)?;
            if !(1..=96).contains(&ctx.session_id.len())
                || !ctx.session_id.is_ascii()
                || decision.gate_id.len() != 32
                || !decision.gate_id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(EDITH_ERR_PROTO);
            }
            let context = proto::GateContext {
                host_ed25519_pub: &ctx.host_ed25519_pub,
                boot_epoch: ctx.boot_epoch,
                session_id: &ctx.session_id,
                session_epoch: ctx.session_epoch,
            };
            Ok(proto::canonical_gate_signing_bytes(&context, &decision))
        })
    })
}

/// # Safety
/// Supply 64 readable bytes and 64 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_normalize_p256_low_s(sig64: *const u8, out_sig64: *mut u8) -> i32 {
    status(|| {
        let out = checked(out_sig64.cast::<[u8; 64]>())?;
        let sig = unsafe { input(sig64, 64, 64)? };
        let low = proto::normalize_p256_signature(sig).map_err(|_| EDITH_ERR_PROTO)?;
        let bytes = low.bytes.try_into().map_err(|_| EDITH_ERR_PROTO)?;
        unsafe { out.write(bytes) };
        Ok(())
    })
}

/// Opaque, single-use handshake. The empty slot stays valid until free.
pub struct EdithNoiseInitiator(Option<proto::NoiseInitiator>);
/// Opaque, uniquely owned connection including both directions' counters.
pub struct EdithTransport(proto::Transport);

/// # Safety
/// Supply two readable key spans and two separate writable output slots.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_noise_initiator_start(
    secret: *const u8,
    secret_len: usize,
    host: *const u8,
    host_len: usize,
    out_init: *mut *mut EdithNoiseInitiator,
    out_msg1: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        let (init, message) = outputs(out_init, out_msg1)?;
        init.write(ptr::null_mut());
        message.write(EdithBytes::default());
        let secret = checked(secret.cast_mut().cast::<[u8; 32]>())?;
        let host = checked(host.cast_mut().cast::<[u8; 32]>())?;
        if secret_len != 32 || host_len != 32 {
            return Err(EDITH_ERR_INVALID_ARG);
        }
        let local = proto::StaticSecret::from(*Zeroizing::new(secret.read()));
        let (pending, first) = proto::NoiseInitiator::start(&local, host.read(), &mut proto::OsRng)
            .map_err(|_| EDITH_ERR_PROTO)?;
        init.write(Box::into_raw(Box::new(EdithNoiseInitiator(Some(pending)))));
        message.write(first.into());
        Ok(())
    })
}

/// # Safety
/// Exclusively borrow a live initiator, a readable response and a distinct
/// writable output. The caller must still free the initiator on either result.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_noise_initiator_finish(
    init: *mut EdithNoiseInitiator,
    msg2: *const u8,
    msg2_len: usize,
    out_transport: *mut *mut EdithTransport,
) -> i32 {
    status(|| unsafe {
        let mut init = checked(init)?;
        let out = checked(out_transport)?;
        out.write(ptr::null_mut());
        let pending = init.as_mut().0.take().ok_or(EDITH_ERR_INVALID_ARG)?;
        let reply = input(msg2, msg2_len, 48)?;
        let transport = pending.finish(reply).map_err(|_| EDITH_ERR_PROTO)?;
        out.write(Box::into_raw(Box::new(EdithTransport(transport))));
        Ok(())
    })
}

/// # Safety
/// Return the live handle from start exactly once, with no calls in progress.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_noise_initiator_free(init: *mut EdithNoiseInitiator) -> i32 {
    status(|| {
        let init = checked(init)?;
        drop(unsafe { Box::from_raw(init.as_ptr()) });
        Ok(())
    })
}

/// # Safety
/// Exclusively borrow a live transport, a readable input and a separate
/// writable output slot. No other calls may use this handle concurrently.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_transport_encrypt(
    transport: *mut EdithTransport,
    plaintext: *const u8,
    plaintext_len: usize,
    out_frame: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        output(out_frame, || {
            let mut handle = checked(transport)?;
            let data = input(plaintext, plaintext_len, proto::MAX_NOISE_PLAINTEXT)?;
            handle.as_mut().0.encrypt(data).map_err(|_| EDITH_ERR_PROTO)
        })
    })
}

/// # Safety
/// Exclusively borrow a live transport, a readable input and a separate
/// writable output slot. No other calls may use this handle concurrently.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_transport_decrypt(
    transport: *mut EdithTransport,
    frame: *const u8,
    frame_len: usize,
    out_plaintext: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        output(out_plaintext, || {
            let mut handle = checked(transport)?;
            let data = input(frame, frame_len, proto::MAX_NOISE_FRAME_BYTES)?;
            handle.as_mut().0.decrypt(data).map_err(|_| EDITH_ERR_PROTO)
        })
    })
}

/// # Safety
/// Return the live handle from finish exactly once, with no calls in progress.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_transport_free(transport: *mut EdithTransport) -> i32 {
    status(|| {
        let transport = checked(transport)?;
        drop(unsafe { Box::from_raw(transport.as_ptr()) });
        Ok(())
    })
}

fn profile(code: u8) -> ResultCode<proto::DisplayProfile> {
    match code {
        0 => Ok(proto::DisplayProfile::RichMobile),
        1 => Ok(proto::DisplayProfile::Epaper296x128),
        _ => Err(EDITH_ERR_INVALID_ARG),
    }
}

/// # Safety
/// Supply a readable JSON span and a separate writable output slot.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_encode_envelope(
    envelope_json: *const u8,
    json_len: usize,
    profile_code: u8,
    out_frame: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        output(out_frame, || {
            let profile = profile(profile_code)?;
            let envelope = json(envelope_json, json_len)?;
            proto::encode_envelope(&envelope, profile).map_err(|_| EDITH_ERR_PROTO)
        })
    })
}

/// # Safety
/// Supply a readable frame and a separate writable output slot.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn edith_decode_envelope(
    frame: *const u8,
    frame_len: usize,
    profile_code: u8,
    out_json: *mut EdithBytes,
) -> i32 {
    status(|| unsafe {
        output(out_json, || {
            let profile = profile(profile_code)?;
            let max = proto::HEADER_BYTES + proto::max_frame_for_profile(profile);
            let bytes = input(frame, frame_len, max)?;
            let envelope = proto::decode_envelope(bytes, profile).map_err(|_| EDITH_ERR_PROTO)?;
            serde_json::to_vec(&envelope).map_err(|_| EDITH_ERR_PROTO)
        })
    })
}

#[cfg(test)]
mod tests;
