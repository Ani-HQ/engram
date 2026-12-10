use engram_core::{
    conformal::{evaluate_conformal_scope, ConformalInput},
    crdt::{merge_canvas, CanvasState},
    graph_engine::{
        pack_submodular_recall, rank_memory_graph, GraphRankInput, SubmodularPackInput,
    },
    lattice::page_matches_spheres,
    redact::redact_secrets,
    url_policy::{validate_engram_endpoint, validate_webhook_url},
    wire_budget::{pack_wire_budget, BudgetCandidate},
};
use serde::Deserialize;
use std::ffi::{c_char, CString};
use std::slice;

unsafe fn read_utf8(ptr: *const u8, len: usize) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    if len == 0 {
        return Some(String::new());
    }
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).ok().map(|s| s.to_string())
}

fn into_c_string(text: String) -> *mut c_char {
    // Strip interior NULs defensively so CString::new never panics.
    let safe = if text.contains('\0') {
        text.replace('\0', "")
    } else {
        text
    };
    CString::new(safe)
        .map(CString::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        let _ = unsafe { CString::from_raw(ptr) };
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_redact_secrets(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    into_c_string(redact_secrets(&input))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_validate_webhook_url(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let payload = match validate_webhook_url(&input) {
        Ok(url) => serde_json::json!({ "ok": true, "url": url }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    };
    into_c_string(payload.to_string())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_validate_engram_endpoint(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let payload = match validate_engram_endpoint(&input) {
        Ok(url) => serde_json::json!({ "ok": true, "url": url }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    };
    into_c_string(payload.to_string())
}

#[derive(Deserialize)]
struct SphereCheckInput {
    slug: Option<String>,
    tags: Option<Vec<String>>,
    sphere: Option<String>,
    granted: Vec<String>,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_page_matches_spheres(ptr: *const u8, len: usize) -> i32 {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return -1;
    };
    let Ok(parsed) = serde_json::from_str::<SphereCheckInput>(&input) else {
        return -1;
    };
    let ok = page_matches_spheres(
        parsed.slug.as_deref(),
        parsed.tags.as_deref(),
        parsed.sphere.as_deref(),
        &parsed.granted,
    );
    if ok { 1 } else { 0 }
}

#[derive(Deserialize)]
struct MergeCanvasInput {
    a: CanvasState,
    b: CanvasState,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_merge_canvas_crdt(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let Ok(parsed) = serde_json::from_str::<MergeCanvasInput>(&input) else {
        return std::ptr::null_mut();
    };
    let merged = merge_canvas(&parsed.a, &parsed.b);
    match serde_json::to_string(&merged) {
        Ok(json) => into_c_string(json),
        Err(_) => std::ptr::null_mut(),
    }
}

#[derive(Deserialize)]
struct PackBudgetInput {
    candidates: Vec<BudgetCandidate>,
    budget_bytes: usize,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_pack_wire_budget(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let Ok(parsed) = serde_json::from_str::<PackBudgetInput>(&input) else {
        return std::ptr::null_mut();
    };
    let packed = pack_wire_budget(&parsed.candidates, parsed.budget_bytes);
    match serde_json::to_string(&packed) {
        Ok(json) => into_c_string(json),
        Err(_) => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_evaluate_conformal_scope(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let Ok(parsed) = serde_json::from_str::<ConformalInput>(&input) else {
        return std::ptr::null_mut();
    };
    let evaluated = evaluate_conformal_scope(&parsed);
    match serde_json::to_string(&evaluated) {
        Ok(json) => into_c_string(json),
        Err(_) => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_rank_memory_graph(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let Ok(parsed) = serde_json::from_str::<GraphRankInput>(&input) else {
        return std::ptr::null_mut();
    };
    let ranked = rank_memory_graph(&parsed);
    match serde_json::to_string(&ranked) {
        Ok(json) => into_c_string(json),
        Err(_) => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn engram_pack_submodular_recall(ptr: *const u8, len: usize) -> *mut c_char {
    let Some(input) = (unsafe { read_utf8(ptr, len) }) else {
        return std::ptr::null_mut();
    };
    let Ok(parsed) = serde_json::from_str::<SubmodularPackInput>(&input) else {
        return std::ptr::null_mut();
    };
    let packed = pack_submodular_recall(&parsed);
    match serde_json::to_string(&packed) {
        Ok(json) => into_c_string(json),
        Err(_) => std::ptr::null_mut(),
    }
}
