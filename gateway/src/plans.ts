// Product prices are explicit and reviewable. Stripe Price IDs stay server-side.
export const TRIAL_DAYS = 14;
export const PLANS = [
  {
    id: "self-hosted", name: "Self-hosted", monthlyPrice: 0, currency: "usd", unit: "your infrastructure",
    description: "Run the full MIT-licensed Rust + Postgres stack on infrastructure you control.",
    features: [
      "All core features: memory, Spheres, Workboard & hooks",
      "Unlimited connected agents",
      "Your database, keys, and access controls",
      "No Engram subscription or billing calls",
    ],
  },
  {
    id: "cloud", name: "Solo Pro", monthlyPrice: 15, annualMonthlyPrice: 12, currency: "usd", unit: "workspace / month",
    description: "Zero-ops personal workspace with iPhone PWA push approvals and cloud sync.",
    features: [
      "All core features + managed cloud sync",
      "iPhone PWA & lock-screen remote approvals",
      "Unlimited connected agents & personal/work/client Spheres",
      "Cancel any time",
    ],
  },
  {
    id: "team", name: "Team", monthlyPrice: 49, includedSeats: 3, extraSeatMonthlyPrice: 15, currency: "usd", unit: "workspace / month · up to 3 seats",
    description: "Shared workspaces, cross-teammate Workboard handoffs, and scoped client channels.",
    features: [
      "Everything in Solo Pro for up to 3 seats (+$15/extra seat)",
      "Shared team workspaces & cross-teammate Workboard",
      "Scoped client channels & reviewed excerpt sharing",
      "Member roles, audit trail & priority onboarding",
    ],
  },
] as const;

export type PaidPlanId = "cloud";

export function paidPlan(value: unknown): PaidPlanId | null {
  return value === "cloud" ? value : null;
}
