import {
  customerFeatures,
  CUSTOMER_REVIEWS_PRICING_ENABLED,
  REVIEW_EMAIL_ALLOWANCES,
  SETUP_FEE_CENTS,
  SUBSCRIPTION_PLANS,
} from "@/lib/stripe/config";
import { FULL_SUITE_DESCRIPTION, FULL_SUITE_HIGHLIGHTS } from "./fullSuitePresentation";

/**
 * Public plan catalog: the plan cards and feature comparison shown on the
 * homepage and the pricing page. Both pages read from here so the two can
 * never disagree. Which plans are actually offered is decided by the caller
 * through `defaultAcquisitionPlans`; this module only describes them.
 */

export const smsActivationFeeLabel = `$${SETUP_FEE_CENTS / 100} one-time SMS activation fee`;
export const formattedPlanPrice = (planKey: keyof typeof SUBSCRIPTION_PLANS) =>
  `$${SUBSCRIPTION_PLANS[planKey].price}`;
const formattedSmsParts = (planKey: keyof typeof SUBSCRIPTION_PLANS) =>
  SUBSCRIPTION_PLANS[planKey].includedSmsParts.toLocaleString("en-US");
const formattedReviewEmails = (planKey: keyof typeof REVIEW_EMAIL_ALLOWANCES) =>
  REVIEW_EMAIL_ALLOWANCES[planKey].toLocaleString("en-US");
const formattedChatOnlyAiReplies =
  SUBSCRIPTION_PLANS.chat_only.includedAiReplies?.toLocaleString("en-US") ??
  "Not defined";

export const chatOnlyPlan = {
  planKey: "chat_only" as const,
  name: "Chat Only",
  price: formattedPlanPrice("chat_only"),
  category: "Website chat",
  billingNote: "No setup fee",
  description:
    "Answer website visitors, capture leads, and book appointments without phone or texting setup.",
  highlights: [
    "Website AI chat widget",
    `${formattedChatOnlyAiReplies} completed AI replies/month`,
    CUSTOMER_REVIEWS_PRICING_ENABLED
      ? `Customer workspace + ${formattedReviewEmails("chat_only")} review emails/month`
      : "Web-chat lead capture + conversation inbox",
    "AI customization + Google Calendar booking",
    "No phone, texting, or setup fee",
  ],
  features: [
    "Website chat widget",
    `${formattedChatOnlyAiReplies} completed AI replies/month`,
    "Custom widget branding",
    "Web-chat lead capture",
    "Contact and conversation inbox",
    "AI answer, tone, FAQ, and service customization",
    "Google Calendar connection",
    "AI appointment scheduling",
    "No phone number, SMS, MMS, or carrier activation",
    "No setup or SMS activation fee",
    ...customerFeatures("chat_only"),
  ],
  highlighted: false,
};

export const existingPlans = [
  {
    planKey: "sms_only" as const,
    name: "SMS Only",
    price: formattedPlanPrice("sms_only"),
    category: "Texting",
    billingNote: smsActivationFeeLabel,
    description: "Send missed callers an automatic text, then follow up yourself from one inbox.",
    highlights: [
      "Local SimplAssist number",
      "Automatic missed-call text-back",
      "Manual SMS inbox + replies",
      "Contact + conversation management",
      `${formattedSmsParts("sms_only")} included SMS parts/month`,
    ],
    features: [
      "One local SimplAssist number",
      "Manual SMS inbox and replies",
      "Automatic missed-call text",
      `${formattedSmsParts("sms_only")} included SMS parts/month`,
      "Contact management",
      "Conversation inbox",
      ...customerFeatures("sms_only"),
      smsActivationFeeLabel,
    ],
    highlighted: false,
  },
  {
    planKey: "sms_and_chat" as const,
    name: "SMS + Web Chat",
    price: formattedPlanPrice("sms_and_chat"),
    category: "Texting + web chat",
    billingNote: smsActivationFeeLabel,
    description: "Let AI handle text and website conversations, capture leads, and book appointments.",
    highlights: [
      "Missed-call follow-up + manual texting",
      "Website chat widget + lead capture",
      "Full AI SMS conversations + customization",
      "Google Calendar booking",
      `${formattedSmsParts("sms_and_chat")} included SMS parts/month`,
    ],
    features: [
      "Missed-call follow-up and manual texting",
      "Website chat widget",
      "Custom widget branding",
      "Web chat lead capture",
      "Full AI SMS conversations",
      "Customize your AI's answers and tone",
      "Google Calendar connection",
      "AI appointment scheduling",
      `${formattedSmsParts("sms_and_chat")} included SMS parts/month`,
      ...customerFeatures("sms_and_chat"),
    ],
    highlighted: true,
  },
  {
    planKey: "full" as const,
    name: "Full Suite",
    price: formattedPlanPrice("full"),
    category: "Text, chat + voice",
    billingNote: smsActivationFeeLabel,
    description: FULL_SUITE_DESCRIPTION,
    highlights: FULL_SUITE_HIGHLIGHTS,
    features: SUBSCRIPTION_PLANS.full.features,
    highlighted: false,
  },
];

export type HomepagePlan = typeof chatOnlyPlan | (typeof existingPlans)[number];
export type HomepagePlanKey = HomepagePlan["planKey"];
export type PlanComparisonValue = boolean | string;

export const comparisonGroups: ReadonlyArray<{
  title: string;
  rows: ReadonlyArray<{
    feature: string;
    values: Record<HomepagePlanKey, PlanComparisonValue>;
  }>;
}> = [
  {
    title: "Price & usage",
    rows: [
      {
        feature: "Includes everything in",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: "Missed-call texting",
          full: "SMS + Web Chat",
        },
      },
      {
        feature: "Completed AI replies/month",
        values: {
          chat_only: formattedChatOnlyAiReplies,
          sms_only: "Not included",
          sms_and_chat: "No set cap",
          full: "No set cap",
        },
      },
      {
        feature: "Included SMS parts/month",
        values: {
          chat_only: formattedSmsParts("chat_only"),
          sms_only: formattedSmsParts("sms_only"),
          sms_and_chat: formattedSmsParts("sms_and_chat"),
          full: formattedSmsParts("full"),
        },
      },
      {
        feature: "Setup / SMS activation fee",
        values: {
          chat_only: "None",
          sms_only: smsActivationFeeLabel,
          sms_and_chat: smsActivationFeeLabel,
          full: smsActivationFeeLabel,
        },
      },
    ],
  },
  ...(CUSTOMER_REVIEWS_PRICING_ENABLED
    ? [{
        title: "Customers & reviews",
        rows: [
          {
            feature: "Customer workspace, notes & tags",
            values: { chat_only: true, sms_only: true, sms_and_chat: true, full: true },
          },
          {
            feature: "Customer CSV import & export",
            values: { chat_only: true, sms_only: true, sms_and_chat: true, full: true },
          },
          {
            feature: "Review emails/billing month",
            values: {
              chat_only: formattedReviewEmails("chat_only"),
              sms_only: formattedReviewEmails("sms_only"),
              sms_and_chat: formattedReviewEmails("sms_and_chat"),
              full: formattedReviewEmails("full"),
            },
          },
          {
            feature: "Scheduled Google review requests by email",
            values: { chat_only: true, sms_only: true, sms_and_chat: true, full: true },
          },
          {
            feature: "One optional email reminder",
            values: { chat_only: true, sms_only: true, sms_and_chat: true, full: true },
          },
        ],
      }]
    : []),
  {
    title: "Channels",
    rows: [
      {
        feature: "One local SimplAssist number",
        values: {
          chat_only: false,
          sms_only: true,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Manual SMS inbox and replies",
        values: {
          chat_only: false,
          sms_only: true,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Automatic missed-call text",
        values: {
          chat_only: false,
          sms_only: true,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Website chat widget",
        values: {
          chat_only: true,
          sms_only: false,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Custom widget branding",
        values: {
          chat_only: true,
          sms_only: false,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Web-chat lead capture",
        values: {
          chat_only: true,
          sms_only: false,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Phone number / SMS carrier activation",
        values: {
          chat_only: "Not included",
          sms_only: true,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "MMS availability",
        values: {
          chat_only: "Not included",
          sms_only: "Not defined",
          sms_and_chat: "Not defined",
          full: "Not defined",
        },
      },
    ],
  },
  {
    title: "AI, leads & inbox",
    rows: [
      {
        feature: "Contact management",
        values: {
          chat_only: true,
          sms_only: true,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Conversation inbox",
        values: {
          chat_only: true,
          sms_only: true,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "Full AI SMS conversations",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "AI customization",
        values: {
          chat_only: "Answers, tone, FAQs & services",
          sms_only: false,
          sms_and_chat: "Answers, tone, FAQs & services",
          full: "Answers, tone, FAQs & services",
        },
      },
    ],
  },
  {
    title: "Calendar & booking",
    rows: [
      {
        feature: "Google Calendar connection",
        values: {
          chat_only: true,
          sms_only: false,
          sms_and_chat: true,
          full: true,
        },
      },
      {
        feature: "AI appointment scheduling",
        values: {
          chat_only: true,
          sms_only: false,
          sms_and_chat: true,
          full: true,
        },
      },
    ],
  },
  {
    title: "Full Suite voice & controls",
    rows: [
      {
        feature: "Custom AI rules and guardrails",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: false,
          full: true,
        },
      },
      {
        feature: "AI voice answering in English",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: false,
          full: true,
        },
      },
      {
        feature: "Included voice minutes/billing month",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: false,
          full: String(SUBSCRIPTION_PLANS.full.includedVoiceMinutes),
        },
      },
      {
        feature: "Voice contact capture and website link texts",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: false,
          full: true,
        },
      },
      {
        feature: "Voice calendar booking",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: false,
          full: true,
        },
      },
      {
        feature: "Voice transcripts and recordings",
        values: {
          chat_only: false,
          sms_only: false,
          sms_and_chat: false,
          full: true,
        },
      },
    ],
  },
];
