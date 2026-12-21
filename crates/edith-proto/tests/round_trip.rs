//! Exercise only the public API at each trust boundary.

use edith_proto::*;
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;

const PROFILE: DisplayProfile = DisplayProfile::Epaper296x128;

fn through_relay(sender: &mut Transport, message: &Envelope) -> Vec<u8> {
    let plaintext = encode_envelope(message, PROFILE).unwrap();
    let packet = RelayClientMsg::Packet {
        header: RelayHeader {
            routing_id: derive_routing_id(&[17; 32]),
            session_epoch: message.session_epoch,
            seq: message.seq,
            flags: 0,
        },
        ciphertext: sender.encrypt(&plaintext).unwrap(),
    };
    let wire = packet.encode().unwrap();
    let RelayClientMsg::Packet { ciphertext, .. } = RelayClientMsg::decode(&wire).unwrap() else {
        panic!("expected relay packet");
    };
    ciphertext
}

fn receive(plaintext: &[u8]) -> Envelope {
    decode_envelope(plaintext, PROFILE).unwrap().unwrap()
}

#[test]
fn paired_device_resumes_and_approves_exactly_once() {
    let mut rng = ChaCha20Rng::from_seed([5; 32]);
    let host_key = generate_static_secret(&mut rng).unwrap();
    let device_key = generate_static_secret(&mut rng).unwrap();
    let paired = PublicKey::from(&device_key);
    let (init, first) =
        NoiseInitiator::start(&device_key, PublicKey::from(&host_key).to_bytes(), &mut rng)
            .unwrap();
    let (pending, reply) = NoiseResponder::respond(
        &host_key,
        &first,
        |peer| peer == paired.as_bytes(),
        &mut rng,
    )
    .unwrap();
    let mut controller = init.finish(&reply).unwrap();

    let ctx = GateContext {
        host_ed25519_pub: &[8; 32],
        boot_epoch: u64::MAX - 1,
        session_id: "build",
        session_epoch: u64::MAX,
    };
    let envelope = |seq, body| Envelope {
        session_id: ctx.session_id.into(),
        session_epoch: ctx.session_epoch,
        seq,
        timestamp_ms: 100,
        body,
    };
    let resume = envelope(
        1,
        MessageBody::ResumeFrom {
            session_epoch: ctx.session_epoch,
            last_seq: 3,
            display_profile: PROFILE,
        },
    );
    let (mut host, plaintext) = pending
        .confirm(&through_relay(&mut controller, &resume))
        .unwrap();
    assert_eq!(receive(&plaintext), resume);
    assert_eq!(host.peer_static(), paired.as_bytes());

    let op = OperationSpec {
        harness: "worker".into(),
        tool_name: "exec".into(),
        argv: vec!["git".into(), "status".into()],
        cwd: None,
        repo: Some("demo".into()),
        target_path: None,
        content_sha256: None,
        env_delta: vec![],
    };
    let mut gate = IssuedGate::issue(&ctx, &op, 100, EPAPER_GATE_TTL_MS, &mut rng).unwrap();
    let request = gate.to_decision_gate(GateKind::Exec, "git status".into(), TaintFlags::empty());
    let send = envelope(4, MessageBody::Event(AgentEvent::DecisionGate(request)));
    let packet = through_relay(&mut host, &send);
    let received = receive(&controller.decrypt(&packet).unwrap());
    let MessageBody::Event(AgentEvent::DecisionGate(view)) = received.body else {
        panic!("expected a gate");
    };
    assert!(project_gate_for_epaper(&view).allow_device_approve);
    let device_id = [22; 16];
    let mut decision = view
        .new_decision(
            GateDecision::Approve,
            device_id,
            SignatureAlgorithm::EcdsaP256,
            &mut rng,
        )
        .unwrap();
    let signed_context = GateContext {
        host_ed25519_pub: ctx.host_ed25519_pub,
        boot_epoch: view.boot_epoch,
        session_id: &received.session_id,
        session_epoch: received.session_epoch,
    };
    let signer = p256::ecdsa::SigningKey::random(&mut rng);
    decision.signature = sign_p256(
        &signer,
        &canonical_gate_signing_bytes(&signed_context, &decision),
    );
    let cmd = ControlCmd::Decide {
        command_id: [42; 16],
        decision,
    };
    assert_eq!(cmd.required_caps(), DeviceCaps::DECIDE);
    let packet = through_relay(&mut controller, &envelope(2, MessageBody::Control(cmd)));
    let answer = receive(&host.decrypt(&packet).unwrap());
    assert_eq!(host.decrypt(&packet), Err(CryptoError::Replay));
    let MessageBody::Control(ControlCmd::Decide { decision, .. }) = answer.body else {
        panic!("expected a signed decision");
    };
    let authority = GateAuthority {
        context: ctx,
        device_id,
        caps: DeviceCaps::DECIDE,
        revoked: false,
        key: DeviceVerifyingKey::EcdsaP256(signer.verifying_key()),
    };
    let mut cache = ReplayCache::new(8);
    assert_eq!(
        gate.verify_and_resolve(&authority, &op, &decision, 101, &mut cache),
        Ok(GateState::Approved)
    );
    assert_eq!(
        gate.verify_and_resolve(&authority, &op, &decision, 102, &mut cache),
        Err(GateError::NotPending)
    );
}
