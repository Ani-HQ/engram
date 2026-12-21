//! Host policy. Classify the immutable operation and resolve the worktree
//! boundary on the host before calling the evaluator.

use crate::{AutonomyLevel, GateContext, IssuedGate, TaintFlags};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationClass {
    ReadOnly,
    WriteInWorktree,
    Exec,
    WriteOutsideWorktree,
    NetworkCall,
    PushMain,
    Deploy,
    DeleteOutsideWorktree,
    DbMigration,
    SecretAccess,
    BillingApi,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateEvaluation {
    Allow,
    RequireApproval,
}

/// Manual requires a decision on every operation. Guarded permits reads and
/// clean local edits. Autopilot additionally permits clean execution and
/// network calls. An unresolved or out-of-tree target always fails closed.
pub fn evaluate_gate(
    level: AutonomyLevel,
    operation: &OperationClass,
    taint: TaintFlags,
    in_worktree: bool,
) -> GateEvaluation {
    use AutonomyLevel::*;
    use GateEvaluation::*;
    use OperationClass::*;

    if !in_worktree || level == Manual {
        return RequireApproval;
    }
    match operation {
        PushMain
        | Deploy
        | DeleteOutsideWorktree
        | DbMigration
        | SecretAccess
        | BillingApi
        | WriteOutsideWorktree => RequireApproval,
        ReadOnly => Allow,
        _ if !taint.is_empty() => RequireApproval,
        WriteInWorktree => Allow,
        Exec | NetworkCall if level == Autopilot => Allow,
        Exec | NetworkCall => RequireApproval,
    }
}

/// Keep one instance per session. A clean input cannot reset earlier taint.
pub struct SessionTaint<'a> {
    context: GateContext<'a>,
    flags: TaintFlags,
}

impl<'a> SessionTaint<'a> {
    pub fn new(context: GateContext<'a>) -> Self {
        Self {
            context,
            flags: TaintFlags::empty(),
        }
    }

    pub fn flags(&self) -> TaintFlags {
        self.flags
    }

    pub fn observe(&mut self, input: TaintFlags) {
        self.flags |= input;
    }

    /// Consume the signed ClearTaint approval during the same host dispatch.
    /// Ordinary approvals, replies and approvals for another session cannot clear it.
    pub fn clear(&mut self, gate: &mut IssuedGate) -> bool {
        if gate.context() != self.context || !gate.take_clear_taint_approval() {
            return false;
        }
        self.flags = TaintFlags::empty();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signing::*;
    use crate::{DeviceCaps, GateDecision, SignatureAlgorithm};
    use AutonomyLevel::*;
    use GateEvaluation::*;
    use OperationClass::*;
    use ed25519_dalek::SigningKey;
    use rand_chacha::{ChaCha20Rng, rand_core::SeedableRng};

    #[test]
    fn destructive_and_tainted_effects_always_require_approval() {
        for level in [Manual, Guarded, Autopilot] {
            for in_tree in [true, false] {
                for op in [
                    PushMain,
                    Deploy,
                    DeleteOutsideWorktree,
                    DbMigration,
                    SecretAccess,
                    BillingApi,
                ] {
                    assert_eq!(
                        evaluate_gate(level, &op, TaintFlags::empty(), in_tree),
                        RequireApproval
                    );
                }
                for op in [Exec, NetworkCall, WriteInWorktree, WriteOutsideWorktree] {
                    for bit in 0..16 {
                        let flags = TaintFlags::from_bits_retain(1 << bit);
                        assert_eq!(evaluate_gate(level, &op, flags, in_tree), RequireApproval);
                    }
                }
            }
        }
    }

    #[test]
    fn clean_worktree_boundary() {
        let clean = TaintFlags::empty();
        assert_eq!(
            evaluate_gate(Manual, &ReadOnly, clean, true),
            RequireApproval
        );
        assert_eq!(
            evaluate_gate(Guarded, &ReadOnly, TaintFlags::all(), true),
            Allow
        );
        assert_eq!(evaluate_gate(Guarded, &WriteInWorktree, clean, true), Allow);
        assert_eq!(evaluate_gate(Guarded, &Exec, clean, true), RequireApproval);
        assert_eq!(evaluate_gate(Autopilot, &Exec, clean, true), Allow);
        assert_eq!(
            evaluate_gate(Autopilot, &Exec, clean, false),
            RequireApproval
        );
        assert_eq!(
            evaluate_gate(Autopilot, &WriteOutsideWorktree, clean, true),
            RequireApproval
        );
    }

    #[test]
    fn sticky_until_signed_clear_for_this_session_only() {
        let ctx = GateContext {
            host_ed25519_pub: &[1; 32],
            boot_epoch: 2,
            session_id: "abc",
            session_epoch: 3,
        };
        let mut taint = SessionTaint::new(ctx);
        taint.observe(TaintFlags::UNTRUSTED_FILE);
        taint.observe(TaintFlags::UNTRUSTED_NETWORK);
        taint.observe(TaintFlags::empty());
        let both = TaintFlags::UNTRUSTED_FILE | TaintFlags::UNTRUSTED_NETWORK;
        assert_eq!(taint.flags(), both);
        let mut rng = ChaCha20Rng::from_seed([4; 32]);
        let key = SigningKey::from_bytes(&[5; 32]);
        let op = clear_taint_operation();
        let mut gate = IssuedGate::issue(&ctx, &op, 10, EPAPER_GATE_TTL_MS, &mut rng).unwrap();
        assert!(!taint.clear(&mut gate));
        assert_eq!(taint.flags(), both);
        let auth = GateAuthority {
            context: ctx,
            device_id: [6; 16],
            revoked: false,
            caps: DeviceCaps::DECIDE,
            key: DeviceVerifyingKey::Ed25519(&key.verifying_key()),
        };
        let mut d = new_gate_decision(
            gate.gate_id(),
            &op,
            GateDecision::Approve,
            gate.expires_at_ms(),
            auth.device_id,
            SignatureAlgorithm::Ed25519,
            &mut rng,
        )
        .unwrap();
        d.signature = sign_ed25519(&key, &canonical_gate_signing_bytes(&ctx, &d));
        gate.verify_and_resolve(&auth, &op, &d, 11, &mut ReplayCache::new(1))
            .unwrap();
        let mut other = SessionTaint::new(GateContext {
            session_epoch: 4,
            ..ctx
        });
        other.observe(both);
        assert!(!other.clear(&mut gate));
        assert_eq!(other.flags(), both);
        assert!(taint.clear(&mut gate));
        assert!(taint.flags().is_empty());
        taint.observe(both);
        assert!(!taint.clear(&mut gate));
        assert_eq!(taint.flags(), both);
    }
}
