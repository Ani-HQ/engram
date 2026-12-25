use super::*;
use edith_proto as proto;
use serde_json::json;
use std::ffi::CStr;
use std::ptr::{null, null_mut};

// Exercise the actual ownership transfer on every successful buffer return.
#[track_caller]
fn owned_bytes(call: impl FnOnce(&mut EdithBytes) -> i32) -> Vec<u8> {
    let mut buf = EdithBytes::default();
    assert_eq!(call(&mut buf), EDITH_OK);
    assert!(buf.len <= buf.cap);
    // SAFETY: The successful call transferred a live, uniquely owned buffer.
    unsafe {
        let result = if buf.len == 0 {
            Vec::new()
        } else {
            assert!(!buf.ptr.is_null());
            std::slice::from_raw_parts(buf.ptr, buf.len).to_vec()
        };
        assert_eq!(edith_bytes_free(buf), EDITH_OK);
        result
    }
}

#[test]
fn panics_become_error_codes() {
    assert_eq!(
        status(|| panic!("simulated protocol panic")),
        EDITH_ERR_PANIC
    );
}

#[test]
fn rejects_overlapping_outputs_and_impossible_input_spans() {
    let mut value = 42.;
    let slot = &raw mut value;
    let mut digest = [0u8; 32];
    unsafe {
        assert_eq!(
            edith_compute_fan_out(10., 1., slot, slot),
            EDITH_ERR_INVALID_ARG
        );
        assert_eq!(value, 42.);
        assert_eq!(
            edith_compute_operation_digest(b"{}".as_ptr(), usize::MAX, digest.as_mut_ptr()),
            EDITH_ERR_INVALID_ARG
        );
    }
}

#[test]
fn abi_constants_messages_and_ble_limits() {
    assert_eq!(edith_abi_version(), 1);
    let codes = [
        EDITH_OK,
        EDITH_ERR_NULL,
        EDITH_ERR_INVALID_ARG,
        EDITH_ERR_PROTO,
        EDITH_ERR_PANIC,
        EDITH_ERR_BUFFER_TOO_SMALL,
    ];
    assert_eq!(codes, [0, 1, 2, 3, 4, 5]);
    for code in codes.into_iter().chain([-1, i32::MAX]) {
        let message = edith_error_message(code);
        assert!(!message.is_null());
        let text = unsafe { CStr::from_ptr(message) }.to_str().unwrap();
        assert!(!text.is_empty());
    }
    for mtu in [0, 11, 23, 240, u16::MAX] {
        assert_eq!(edith_ble_payload_limit(mtu), proto::ble_payload_limit(mtu));
    }
    assert_eq!(unsafe { edith_bytes_free(EdithBytes::default()) }, EDITH_OK);
}

#[test]
fn null_inputs_outputs_and_handles_are_rejected() {
    #[track_caller]
    fn expect_null(code: i32) {
        assert_eq!(code, EDITH_ERR_NULL);
    }

    let mut out = EdithBytes::default();
    let mut key = [0; 32];
    unsafe {
        expect_null(edith_compute_fan_out(1., 2., null_mut(), &mut 0.));
        expect_null(edith_compute_operation_digest(null(), 1, key.as_mut_ptr()));
        expect_null(edith_normalize_p256_low_s(null(), null_mut()));
        expect_null(edith_project_gate_for_epaper(null(), 0, &mut out));
        expect_null(edith_gate_signing_bytes(null(), 0, null(), 0, &mut out));
        expect_null(edith_encode_envelope(null(), 0, 0, &mut out));
        expect_null(edith_decode_envelope(null(), 0, 1, &mut out));
        expect_null(edith_noise_initiator_start(
            null(),
            32,
            key.as_ptr(),
            32,
            &mut null_mut(),
            &mut out,
        ));
        expect_null(edith_noise_initiator_finish(
            null_mut(),
            [0; 48].as_ptr(),
            48,
            &mut null_mut(),
        ));
        expect_null(edith_transport_encrypt(
            null_mut(),
            key.as_ptr(),
            32,
            &mut out,
        ));
        expect_null(edith_transport_decrypt(
            null_mut(),
            key.as_ptr(),
            32,
            &mut out,
        ));
        expect_null(edith_noise_initiator_free(null_mut()));
        expect_null(edith_transport_free(null_mut()));
    }
    assert!(out.ptr.is_null());
}

#[test]
fn fan_out_preserves_zero_sentinel_and_rejects_lossy_milliseconds() {
    let compute = |n, i| {
        let (mut fan, mut demand) = (0., 0.);
        let status = unsafe { edith_compute_fan_out(n, i, &mut fan, &mut demand) };
        (status, fan, demand)
    };
    assert_eq!(compute(3000., 1000.), (EDITH_OK, 4., 0.25));
    assert_eq!(compute(1., 0.), (EDITH_OK, 0., 0.));
    for bad in [-1., 0.5, f64::NAN, f64::INFINITY, (1u64 << 53) as f64] {
        assert_eq!(compute(bad, 1.).0, EDITH_ERR_INVALID_ARG);
        assert_eq!(compute(1., bad).0, EDITH_ERR_INVALID_ARG);
    }
}

#[test]
fn digest_matches_protocol_and_rejects_bad_json_and_lengths() {
    let input = br#"{"harness":"codex","tool_name":"exec","argv":["git","status"],"env_delta":[["LANG","C"]]}"#;
    let operation = serde_json::from_slice(input).unwrap();
    let mut digest = [0; 32];
    let mut compute = |bytes: &[u8]| unsafe {
        edith_compute_operation_digest(bytes.as_ptr(), bytes.len(), digest.as_mut_ptr())
    };
    assert_eq!(compute(&[0xff]), EDITH_ERR_INVALID_ARG);
    assert_eq!(compute(b"{"), EDITH_ERR_PROTO);
    assert_eq!(compute(&vec![b' '; 384 * 1024 + 1]), EDITH_ERR_INVALID_ARG);
    assert_eq!(compute(input), EDITH_OK);
    assert_eq!(digest, proto::compute_operation_digest(&operation));
    let code = unsafe { edith_compute_operation_digest(input.as_ptr(), input.len(), null_mut()) };
    assert_eq!(code, EDITH_ERR_NULL);
}

#[test]
fn normalizes_raw_high_s_and_rejects_invalid_signature() {
    let high = [0x90; 64];
    let mut low = [0; 64];
    unsafe {
        assert_eq!(
            edith_normalize_p256_low_s(high.as_ptr(), low.as_mut_ptr()),
            EDITH_OK
        );
        assert_ne!(low, high);
        assert_eq!(
            low.as_slice(),
            proto::normalize_p256_signature(&high).unwrap().bytes
        );
        assert_eq!(
            edith_normalize_p256_low_s([0; 64].as_ptr(), low.as_mut_ptr()),
            EDITH_ERR_PROTO
        );
    }
}

fn gate() -> proto::DecisionGate {
    proto::DecisionGate {
        boot_epoch: u64::MAX,
        gate_id: "ab".repeat(16),
        operation_digest: [1; 32],
        expires_at_ms: 60_000,
        repo: Some("project".into()),
        kind: proto::GateKind::Question,
        summary: format!("review {} before merge", "界".repeat(100)),
        taint: proto::TaintFlags::UNTRUSTED_FILE,
    }
}

#[test]
fn truncated_tainted_gate_preserves_tail_and_blocks_device_approval() {
    let gate = gate();
    let input = serde_json::to_vec(&gate).unwrap();
    let result = owned_bytes(|out| unsafe {
        edith_project_gate_for_epaper(input.as_ptr(), input.len(), out)
    });
    let view: serde_json::Value = serde_json::from_slice(&result).unwrap();
    assert_eq!(
        view["summary"],
        proto::project_gate_for_epaper(&gate).summary
    );
    assert!(view["summary"].as_str().unwrap().ends_with("before merge"));
    assert_eq!(view["is_truncated"], true);
    assert_eq!(view["allow_device_approve"], false);
    assert_eq!(view["kind"], json!(gate.kind));
    assert_eq!(view["taint"], json!(gate.taint));
}

#[test]
fn signing_bytes_preserve_full_epochs_and_utf8_payload() {
    let gate = gate();
    let ctx = proto::GateContext {
        host_ed25519_pub: &[2; 32],
        boot_epoch: gate.boot_epoch,
        session_id: "session-7",
        session_epoch: u64::MAX - 1,
    };
    let context = json!({
        "host_ed25519_pub": ctx.host_ed25519_pub,
        "boot_epoch": ctx.boot_epoch.to_string(),
        "session_id": ctx.session_id,
        "session_epoch": ctx.session_epoch.to_string(),
    })
    .to_string();
    let mut decision = gate
        .new_decision(
            proto::GateDecision::Reply(" yes ✓ ".into()),
            [3; 16],
            proto::SignatureAlgorithm::EcdsaP256,
            &mut proto::OsRng,
        )
        .unwrap();
    decision.signature.bytes = vec![0; 64];
    let input = serde_json::to_vec(&decision).unwrap();
    let bytes = owned_bytes(|out| unsafe {
        edith_gate_signing_bytes(
            context.as_ptr(),
            context.len(),
            input.as_ptr(),
            input.len(),
            out,
        )
    });
    assert_eq!(bytes, proto::canonical_gate_signing_bytes(&ctx, &decision));
}

#[test]
fn envelope_profiles_round_trip_and_skip_unknown_tags() {
    let mut envelope = proto::Envelope {
        session_id: "mobile".into(),
        session_epoch: u64::MAX,
        seq: 42,
        timestamp_ms: 1_710_000_000_000,
        body: proto::MessageBody::Ping,
    };
    let input = serde_json::to_vec(&envelope).unwrap();
    let encode = |input: &[u8], profile, out: &mut EdithBytes| unsafe {
        edith_encode_envelope(input.as_ptr(), input.len(), profile, out)
    };
    let decode = |frame: &[u8], profile, out: &mut EdithBytes| unsafe {
        edith_decode_envelope(frame.as_ptr(), frame.len(), profile, out)
    };
    let mut out = EdithBytes::default();
    assert_eq!(encode(&input, 2, &mut out), EDITH_ERR_INVALID_ARG);
    for (code, profile) in [
        (0, proto::DisplayProfile::RichMobile),
        (1, proto::DisplayProfile::Epaper296x128),
    ] {
        let mut frame = owned_bytes(|out| encode(&input, code, out));
        assert_eq!(frame, proto::encode_envelope(&envelope, profile).unwrap());
        assert_eq!(owned_bytes(|out| decode(&frame, code, out)), input);
        frame[2..4].copy_from_slice(&u16::MAX.to_le_bytes());
        assert_eq!(owned_bytes(|out| decode(&frame, code, out)), b"null");
        frame.push(0);
        assert_eq!(decode(&frame, code, &mut out), EDITH_ERR_PROTO);
    }
    // A body larger than e-paper's budget still fits on mobile.
    let text = "x".repeat(proto::MAX_EPAPER_FRAME_BYTES);
    envelope.body =
        proto::MessageBody::Event(proto::AgentEvent::Output(proto::OutputPayload::Text(text)));
    let large = serde_json::to_vec(&envelope).unwrap();
    let frame = owned_bytes(|out| encode(&large, 0, out));
    assert_eq!(encode(&large, 1, &mut out), EDITH_ERR_PROTO);
    assert_eq!(decode(&frame, 1, &mut out), EDITH_ERR_INVALID_ARG);
}

#[test]
fn terminal_ext_json_from_ios_round_trips_as_tag_8() {
    let encode = |input: &[u8], profile, out: &mut EdithBytes| unsafe {
        edith_encode_envelope(input.as_ptr(), input.len(), profile, out)
    };
    let decode = |frame: &[u8], profile, out: &mut EdithBytes| unsafe {
        edith_decode_envelope(frame.as_ptr(), frame.len(), profile, out)
    };
    let bodies = [
        r#"{"Terminal":{"Style":{"rev":"9007199254740993","part":0,"total":1,"rows":[{"row":0,"runs":[{"start":0,"len":5,"fg":2,"bg":0,"attrs":1}]}],"scrolled":[{"seq":"7","text":"done","runs":[{"start":0,"len":4,"fg":50331647,"bg":16777412,"attrs":24}]}]}}}"#,
        r#"{"Terminal":{"ScrollbackPage":{"before_seq":"7","has_more":true,"lines":[{"seq":"6","text":"older","runs":[]}]}}}"#,
        r#"{"Terminal":{"RequestScrollback":{"command_id":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16],"before_seq":"7","limit":100}}}"#,
        r#"{"Terminal":{"RequestScrollback":{"command_id":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16],"before_seq":null,"limit":100}}}"#,
    ];
    for body in bodies {
        let input = format!(
            r#"{{"session_id":"s1","session_epoch":1,"seq":2,"timestamp_ms":3,"body":{body}}}"#
        );
        let frame = owned_bytes(|out| encode(input.as_bytes(), 0, out));
        assert_eq!(&frame[2..4], &[8, 0]);
        let json = owned_bytes(|out| decode(&frame, 0, out));
        let decoded: proto::Envelope = serde_json::from_slice(&json).unwrap();
        let expected: proto::Envelope = serde_json::from_str(&input).unwrap();
        assert_eq!(decoded, expected);
    }
    // Escape bytes in scrollback text never cross the FFI boundary.
    let bad = r#"{"session_id":"s1","session_epoch":1,"seq":2,"timestamp_ms":3,"body":{"Terminal":{"ScrollbackPage":{"before_seq":7,"has_more":false,"lines":[{"seq":6,"text":"\u001b[31mred","runs":[]}]}}}}"#;
    let mut out = EdithBytes::default();
    assert_eq!(encode(bad.as_bytes(), 0, &mut out), EDITH_ERR_PROTO);
}

#[test]
fn transcript_ext_tag_9_round_trips_through_ffi() {
    let encode = |input: &[u8], profile: u8, out: &mut EdithBytes| unsafe {
        edith_encode_envelope(input.as_ptr(), input.len(), profile, out)
    };
    let decode = |input: &[u8], profile: u8, out: &mut EdithBytes| unsafe {
        edith_decode_envelope(input.as_ptr(), input.len(), profile, out)
    };
    let sample = json!({
        "session_id": "claude-1",
        "session_epoch": "18446744073709551610",
        "seq": 5,
        "timestamp_ms": 1_700_000_000_123i64,
        "body": {
            "Transcript": {
                "Batch": {
                    "cursor": "9007199254740993",
                    "entries": [
                        {
                            "id": "entry-1",
                            "role": "ToolUse",
                            "title": "Bash",
                            "body": "cargo test",
                            "is_error": false,
                            "timestamp_ms": 1_700_000_000_123i64
                        }
                    ]
                }
            }
        }
    });
    let input = serde_json::to_string(&sample).unwrap();
    let frame = owned_bytes(|out| encode(input.as_bytes(), 0, out));
    assert_eq!(frame[2], 9);
    let back = owned_bytes(|out| decode(&frame, 0, out));
    let decoded: proto::Envelope = serde_json::from_slice(&back).unwrap();
    let expected: proto::Envelope = serde_json::from_str(&input).unwrap();
    assert_eq!(decoded, expected);

    let bad = json!({
        "session_id": "claude-1",
        "session_epoch": 1,
        "seq": 5,
        "timestamp_ms": 1,
        "body": {
            "Transcript": {
                "Batch": {
                    "cursor": 0,
                    "entries": [{
                        "id": "bad id",
                        "role": "User",
                        "title": null,
                        "body": "hi",
                        "is_error": false,
                        "timestamp_ms": 1
                    }]
                }
            }
        }
    });
    let bad_s = serde_json::to_string(&bad).unwrap();
    let mut out = EdithBytes::default();
    assert_eq!(encode(bad_s.as_bytes(), 0, &mut out), EDITH_ERR_PROTO);
}

#[test]
fn surface_ext_tag_10_round_trips_through_ffi() {
    let encode = |input: &[u8], profile: u8, out: &mut EdithBytes| unsafe {
        edith_encode_envelope(input.as_ptr(), input.len(), profile, out)
    };
    let decode = |input: &[u8], profile: u8, out: &mut EdithBytes| unsafe {
        edith_decode_envelope(input.as_ptr(), input.len(), profile, out)
    };
    let sample = json!({
        "session_id": "claude-1",
        "session_epoch": "18446744073709551610",
        "seq": 6,
        "timestamp_ms": 1_700_000_000_500i64,
        "body": {
            "Surface": {
                "Update": {
                    "surface_id": "surf-1",
                    "rev": "9007199254740995",
                    "title": "Decision needed",
                    "subtitle": "Pick rollout mode",
                    "kind": "Decision",
                    "blocks": [
                        { "Notice": { "tone": "Warning", "text": "Staging first recommended" } },
                        { "Choices": {
                            "group_id": "rollout",
                            "prompt": "Where to deploy?",
                            "multi": false,
                            "options": [
                                { "id": "staging", "label": "Staging", "description": null },
                                { "id": "prod", "label": "Prod", "description": "Direct deploy" }
                            ]
                        }}
                    ],
                    "actions": [
                        { "id": "confirm", "label": "Confirm", "style": "Primary", "requires_confirm": false }
                    ],
                    "timestamp_ms": 1_700_000_000_500i64
                }
            }
        }
    });
    let input = serde_json::to_string(&sample).unwrap();
    let frame = owned_bytes(|out| encode(input.as_bytes(), 0, out));
    assert_eq!(frame[2], 10);
    let back = owned_bytes(|out| decode(&frame, 0, out));
    let decoded: proto::Envelope = serde_json::from_slice(&back).unwrap();
    let expected: proto::Envelope = serde_json::from_str(&input).unwrap();
    assert_eq!(decoded, expected);
}

#[test]
fn failed_noise_handshake_releases_pending_handle_without_a_transport() {
    let secret = [7; 32];
    let pinned = proto::PublicKey::from(&proto::StaticSecret::from([9; 32])).to_bytes();
    let mut init = null_mut();
    let mut transport = null_mut();
    let mut start = |len, out: &mut EdithBytes| unsafe {
        edith_noise_initiator_start(secret.as_ptr(), len, pinned.as_ptr(), 32, &mut init, out)
    };
    assert_eq!(start(31, &mut EdithBytes::default()), EDITH_ERR_INVALID_ARG);
    assert_eq!(owned_bytes(|out| start(32, out)).len(), 96);
    unsafe {
        let status = edith_noise_initiator_finish(init, [0; 48].as_ptr(), 48, &mut transport);
        assert_eq!(status, EDITH_ERR_PROTO);
        assert!(transport.is_null());
        assert_eq!(edith_noise_initiator_free(init), EDITH_OK);
    }
}

#[test]
fn noise_ik_authenticates_both_directions_and_rejects_replay() {
    let secret = [7; 32];
    let device = proto::PublicKey::from(&proto::StaticSecret::from(secret));
    let host = proto::StaticSecret::from([9; 32]);
    let pinned = proto::PublicKey::from(&host).to_bytes();
    let mut init = null_mut();
    let first = owned_bytes(|out| unsafe {
        edith_noise_initiator_start(secret.as_ptr(), 32, pinned.as_ptr(), 32, &mut init, out)
    });
    let (pending, reply) = proto::NoiseResponder::respond(
        &host,
        &first,
        |peer| peer == device.as_bytes(),
        &mut proto::OsRng,
    )
    .unwrap();
    let mut transport = null_mut();
    unsafe {
        let finish =
            |out: &mut _| edith_noise_initiator_finish(init, reply.as_ptr(), reply.len(), out);
        assert_eq!(finish(&mut transport), EDITH_OK);
        assert_eq!(finish(&mut null_mut()), EDITH_ERR_INVALID_ARG);
        assert_eq!(edith_noise_initiator_free(init), EDITH_OK);
    }
    let encrypt = |data: &[u8], out| unsafe {
        edith_transport_encrypt(transport, data.as_ptr(), data.len(), out)
    };
    let large = vec![0; proto::MAX_NOISE_PLAINTEXT + 1];
    let mut out = EdithBytes::default();
    assert_eq!(encrypt(&large, &mut out), EDITH_ERR_INVALID_ARG);
    assert_eq!(encrypt(b"resume", null_mut()), EDITH_ERR_NULL);
    let hello = owned_bytes(|out| encrypt(b"resume", out));
    assert_eq!(&hello[..8], &0u64.to_le_bytes());
    let (mut host, plaintext) = pending.confirm(&hello).unwrap();
    assert_eq!(plaintext, b"resume");
    let decrypt = |data: &[u8], out: &mut EdithBytes| unsafe {
        edith_transport_decrypt(transport, data.as_ptr(), data.len(), out)
    };
    let empty = host.encrypt(b"").unwrap();
    assert!(owned_bytes(|out| decrypt(&empty, out)).is_empty());
    let response = host.encrypt(b"ready").unwrap();
    let mut damaged = response.clone();
    damaged[8] ^= 1;
    assert_eq!(decrypt(&damaged, &mut out), EDITH_ERR_PROTO);
    assert!(out.ptr.is_null());
    assert_eq!(owned_bytes(|out| decrypt(&response, out)), b"ready");
    assert_eq!(decrypt(&response, &mut out), EDITH_ERR_PROTO);
    assert_eq!(unsafe { edith_transport_free(transport) }, EDITH_OK);
}
