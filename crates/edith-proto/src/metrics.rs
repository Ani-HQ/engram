//! Fan-out estimates and attention-sensitive alert routing.

use crate::{AlertRoute, FanOutMetrics, UserAttentionState};

/// Zero interaction time gives no finite fan-out estimate. Return a zero
/// sentinel for both metrics so even an empty sample round-trips through JSON.
pub fn compute_fan_out(mean_neglect_ms: u64, mean_interaction_ms: u64) -> FanOutMetrics {
    if mean_interaction_ms == 0 {
        return FanOutMetrics {
            fan_out: 0.0,
            attention_demand: 0.0,
        };
    }
    let interaction = mean_interaction_ms as f64;
    let cycle = mean_neglect_ms as f64 + interaction;
    FanOutMetrics {
        fan_out: cycle / interaction,
        attention_demand: interaction / cycle,
    }
}

/// Urgency and deferral cost are scores from 0 to 100. Take the larger
/// estimate, adding 20 points when other agents are stalled. Focus raises the
/// interruption threshold. Away and do-not-disturb never trigger a buzz.
pub fn should_interrupt(
    urgency: u8,
    blocks_other_agents: bool,
    user_state: UserAttentionState,
    defer_cost: u8,
) -> AlertRoute {
    use AlertRoute::*;
    use UserAttentionState::*;
    let score = urgency
        .max(defer_cost)
        .saturating_add(if blocks_other_agents { 20 } else { 0 });
    match user_state {
        DoNotDisturb => QuietInbox,
        Available if score >= 70 => BuzzNow,
        Focused if score >= 90 => BuzzNow,
        Available if score >= 30 => Banner,
        Focused | Away if score >= 60 => Banner,
        _ => QuietInbox,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AlertRoute::*;
    use UserAttentionState::*;

    #[test]
    fn fan_out_and_demand_are_reciprocal_for_observed_interactions() {
        assert_eq!(
            compute_fan_out(3000, 1000),
            FanOutMetrics {
                fan_out: 4.0,
                attention_demand: 0.25
            }
        );
        assert_eq!(compute_fan_out(0, 10).fan_out, 1.0);
        assert_eq!(compute_fan_out(u64::MAX, u64::MAX).fan_out, 2.0);
        assert_eq!(compute_fan_out(10, 0).fan_out, 0.0);
        assert_eq!(compute_fan_out(0, 0).attention_demand, 0.0);
    }

    #[test]
    fn attention_and_cost_change_the_route() {
        assert_eq!(should_interrupt(5, false, Available, 10), QuietInbox);
        assert_eq!(should_interrupt(50, false, Available, 10), Banner);
        assert_eq!(should_interrupt(50, true, Available, 10), BuzzNow);
        assert_eq!(should_interrupt(50, true, Focused, 10), Banner);
        assert_eq!(should_interrupt(0, false, Focused, 90), BuzzNow);
        assert_eq!(should_interrupt(100, true, Away, 100), Banner);
        assert_eq!(should_interrupt(255, true, DoNotDisturb, 100), QuietInbox);
    }
}
