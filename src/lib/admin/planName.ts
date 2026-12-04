import type { SubscriptionPlan } from "@/types/database";

/**
 * The one short name the admin area uses for each plan, so the same account
 * never reads "Starter", "sms only" and "sms_only" in different places.
 */
const ADMIN_PLAN_NAMES = {
  chat_only: "Chat Only",
  sms_only: "Starter",
  sms_and_chat: "Growth",
  full: "Pro",
} as const satisfies Record<SubscriptionPlan, string>;

export function adminPlanName(plan: SubscriptionPlan): string {
  return ADMIN_PLAN_NAMES[plan];
}
