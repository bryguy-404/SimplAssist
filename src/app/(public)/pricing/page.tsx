import Link from "next/link";
import {
  FeatureFaqs,
  FeaturePage,
  featureHeading,
  featureMetadata,
  sectionHeading,
} from "@/components/marketing/feature-page";
import { PlanComparisonCell } from "@/components/marketing/plan-comparison-cell";
import { FullSuiteWaitlistButton } from "@/components/waitlist/FullSuiteWaitlistButton";
import { isChatOnlyPublicLaunchEnabled } from "@/lib/billing/chatOnlyPublicLaunch.server";
import { FULL_SUITE_USAGE_NOTE } from "@/lib/billing/fullSuitePresentation";
import { defaultAcquisitionPlans, isPlanAvailable } from "@/lib/billing/planAvailability";
import {
  chatOnlyPlan,
  comparisonGroups,
  existingPlans,
  type HomepagePlanKey,
} from "@/lib/billing/publicPlanCatalog";
import {
  CUSTOMER_REVIEWS_PRICING_ENABLED,
  SETUP_FEE_CENTS,
  SUBSCRIPTION_PLANS,
} from "@/lib/stripe/config";
import { accentText, body, btnPrimary, btnSecondary, card, ink, inlineLink, tile } from "@/lib/theme-v2/theme";

const path = "/pricing";
// The Chat Only offer is decided per request, like the homepage.
export const dynamic = "force-dynamic";

const setupFee = SETUP_FEE_CENTS / 100;

/** Who each plan is for, in the customer's terms, with the page that explains it. */
const PLAN_FIT: Record<HomepagePlanKey, { need: string; text: string; href: string; linkText: string } | null> = {
  chat_only: {
    need: "Customers find you through your website",
    text: "Chat Only answers website visitors, captures their details, and helps them book. It needs no phone number, texting, or setup fee.",
    href: "/ai-chatbot-for-small-business",
    linkText: "How website chat works",
  },
  sms_only: null,
  sms_and_chat: {
    need: "Customers call, and you can't always pick up",
    text: "SMS + Web Chat texts missed callers, lets AI carry the text conversation, and adds website chat and booking.",
    href: "/missed-call-text-back",
    linkText: "How missed-call text back works",
  },
  full: {
    need: "Callers want to talk to someone",
    text: "Full Suite adds an AI receptionist that speaks with callers, answers questions, and collects their details.",
    href: "/ai-receptionist-for-small-business",
    linkText: "How the AI receptionist works",
  },
};

function content() {
  const chatOnly = isChatOnlyPublicLaunchEnabled();
  const publicPlans = defaultAcquisitionPlans(chatOnly);
  const plans = [chatOnlyPlan, ...existingPlans].filter((plan) => publicPlans.includes(plan.planKey));
  const lowest = chatOnly ? SUBSCRIPTION_PLANS.chat_only : SUBSCRIPTION_PLANS.sms_and_chat;
  return {
    chatOnly,
    plans,
    lowest,
    title: "Pricing: AI Receptionist, Text Back & Chat | SimplAssist",
    description: `SimplAssist plans from $${lowest.price}/month. Compare website chat, missed-call text back, and AI phone answering, with every limit and the one-time setup fee listed.`,
  };
}

export function generateMetadata() {
  const { title, description } = content();
  return featureMetadata(path, title, description);
}

export default function PricingPage() {
  const { chatOnly, plans, lowest, title, description } = content();
  const sms = SUBSCRIPTION_PLANS.sms_and_chat;
  const full = SUBSCRIPTION_PLANS.full;
  const fullAvailable = isPlanAvailable("full");
  const isAvailable = (planKey: HomepagePlanKey) =>
    planKey === "chat_only" ? chatOnly : isPlanAvailable(planKey);
  const priceList = plans.map((plan) => `${plan.name} is ${plan.price}/month`).join(", ");

  const faqs = [
    {
      question: "How much does SimplAssist cost?",
      answer: `${priceList}. Plans are billed monthly with no contract. Paid SMS activation has a one-time $${setupFee} setup fee per business${chatOnly ? "; Chat Only has no setup fee" : ""}.`,
    },
    {
      question: "What is the setup fee, and who pays it?",
      answer: `The one-time $${setupFee} setup fee applies when a business activates paid SMS, which includes SMS + Web Chat and Full Suite. It covers the carrier registration U.S. mobile carriers require before a business can send automated texts. It is charged once per business and is non-refundable once registration begins.`,
    },
    {
      question: "Is there a contract? Can I cancel?",
      answer: "There is no contract. Plans are billed monthly and you can cancel at any time. Refunds are not provided for partial months.",
    },
    {
      question: "Can I change plans later?",
      answer: "Yes, from your billing page. An upgrade shows the amount due before you confirm and takes effect after payment succeeds. A scheduled downgrade takes effect at your next renewal. Messages and voice minutes you have already used are not reset by a plan change.",
    },
    {
      question: "What is an SMS part?",
      answer: "An SMS part is the unit carriers use to count text messages. A short text is one part. A longer text is split into several parts, and each part counts toward your monthly allowance.",
    },
    {
      question: "What happens if I use all my included SMS parts?",
      answer: "Outbound texting pauses for the rest of that billing period unless you upgrade to a plan with a larger allowance. Your allowance starts again with the next billing period. You can review usage in your dashboard.",
    },
    {
      question: "What happens when the included voice minutes run out?",
      answer: `Full Suite includes ${full.includedVoiceMinutes} voice minutes per billing month. There are no automatic paid voice overages. Minutes reset each billing month and do not roll over.`,
    },
    {
      question: "Which plan includes the AI receptionist?",
      answer: `AI phone answering is included in Full Suite at $${full.price}/month${fullAvailable ? "" : ", which is currently coming soon"}. SMS + Web Chat at $${sms.price}/month covers missed-call text back, AI text conversations, and website chat without phone answering.`,
    },
  ];

  return (
    <FeaturePage path={path} title={title} description={description} breadcrumb="Pricing">
      <section className="pb-10">
        <p className={`mb-4 text-sm font-bold ${accentText}`}>PRICING</p>
        <h1 className={featureHeading}>SimplAssist pricing, <span className={accentText}>with every limit listed.</span></h1>
        <p className={`mt-6 max-w-3xl text-lg leading-8 ${body}`}>Monthly plans from ${lowest.price}. No contracts. Paid SMS activation has a one-time ${setupFee} setup fee for carrier registration{chatOnly ? "; Chat Only has no setup fee" : ""}.{CUSTOMER_REVIEWS_PRICING_ENABLED ? " Every plan includes a Customers workspace and Google review requests by email." : ""}</p>
      </section>

      <section aria-labelledby="plans-heading" className="pb-6">
        <h2 id="plans-heading" className="sr-only">Plans</h2>
        <div className={`grid items-stretch gap-5 ${plans.length >= 3 ? "lg:grid-cols-3" : "md:grid-cols-2"}`}>
          {plans.map((plan) => {
            const available = isAvailable(plan.planKey);
            const headingId = `plan-${plan.planKey}`;
            return (
              <article key={plan.planKey} data-plan-card={plan.planKey} aria-labelledby={headingId} className={`${card} flex h-full flex-col p-7 ${plan.highlighted ? "outline outline-2 outline-[rgba(194,65,12,.30)] dark:outline-[rgba(255,145,77,.42)]" : ""}`}>
                <div className="mb-3 flex min-h-7 flex-wrap items-center justify-between gap-2">
                  <span className={`text-xs font-extrabold uppercase tracking-[0.09em] ${body}`}>{plan.category}</span>
                  {plan.highlighted && <span className="rounded-full bg-[#ea580c] px-3 py-1.5 text-[12px] font-extrabold text-white dark:bg-[#ff914d] dark:text-[#16100b]">Most Popular</span>}
                  {!available && <span className="rounded-full border border-[#f5dcc4] bg-[#fdf1e7] px-3 py-1.5 text-[12px] font-extrabold text-[#c2410c] dark:border-[#ff914d]/30 dark:bg-[#ff914d]/10 dark:text-[#ffd7bf]">Coming Soon</span>}
                </div>
                <h3 id={headingId} className={`text-2xl font-bold ${ink}`}>{plan.name}</h3>
                <p className={`mt-2 leading-7 ${body}`}>{plan.description}</p>
                <p className={`mt-5 text-5xl font-extrabold tracking-tight ${ink}`}>
                  <span aria-hidden="true">{plan.price}<span className={`text-lg font-medium ${body}`}>/month</span></span>
                  <span className="sr-only">{plan.price} per month</span>
                </p>
                <p className={`mt-2 text-sm font-semibold ${accentText}`}>{plan.billingNote}</p>
                <ul data-plan-highlights={plan.planKey} className={`my-6 flex-1 list-disc space-y-3 pl-5 leading-6 ${body}`}>
                  {plan.highlights.map((item) => <li key={item}>{item}</li>)}
                </ul>
                {available
                  ? <Link href="/signup" aria-label={`Get started with ${plan.name}`} className={`${plan.highlighted ? btnPrimary : btnSecondary} w-full`}>Get started</Link>
                  : <FullSuiteWaitlistButton className={`${btnSecondary} w-full`} />}
              </article>
            );
          })}
        </div>
        <p className={`mt-5 text-sm leading-6 ${body}`}>{FULL_SUITE_USAGE_NOTE}</p>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>Which plan fits your business?</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Start from how your customers reach you. You can change plans later from your billing page.</p>
        <div className={`mt-8 grid gap-5 ${plans.length >= 3 ? "md:grid-cols-3" : "md:grid-cols-2"}`}>
          {plans.map((plan) => {
            const fit = PLAN_FIT[plan.planKey];
            if (!fit) return null;
            return (
              <article key={plan.planKey} className={`${card} p-6 sm:p-8`}>
                <p className={`text-sm font-bold ${accentText}`}>{plan.name.toUpperCase()}</p>
                <h3 className={`mt-3 text-xl font-bold ${ink}`}>{fit.need}</h3>
                <p className={`mt-3 leading-7 ${body}`}>{fit.text}</p>
                <Link href={fit.href} className={`${inlineLink} mt-5 inline-block text-sm underline underline-offset-4`}>{fit.linkText}</Link>
              </article>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="compare-heading" className="pb-6">
        <h2 id="compare-heading" className={sectionHeading}>Compare every feature.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>The complete list of what each plan includes, with its monthly allowances.</p>
        <div className={`${card} mt-8 overflow-hidden p-0`}>
          <div role="region" aria-labelledby="compare-heading" tabIndex={0} className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-orange-600">
            <table data-plan-comparison className="w-full min-w-[640px] border-collapse text-left text-sm">
              <caption className="sr-only">Complete feature comparison for SimplAssist plans</caption>
              <thead>
                <tr>
                  <th scope="col" className={`border-b border-stone-200 px-4 py-4 align-bottom text-xs font-extrabold uppercase tracking-[0.08em] dark:border-white/10 sm:px-5 ${body}`}>Feature</th>
                  {plans.map((plan) => (
                    <th key={plan.planKey} scope="col" className="min-w-[150px] border-b border-stone-200 px-4 py-4 text-center align-top dark:border-white/10">
                      <span className={`block text-base font-extrabold ${ink}`}>{plan.name}</span>
                      <span className={`mt-1 block text-sm font-semibold ${body}`}>{plan.price}/month</span>
                      {!isAvailable(plan.planKey) && <span className={`mt-1 block text-xs font-semibold ${accentText}`}>Coming soon</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              {comparisonGroups.map((group) => (
                <tbody key={group.title} data-comparison-group={group.title}>
                  <tr>
                    <th scope="rowgroup" colSpan={plans.length + 1} className="border-b border-stone-200 bg-stone-100 px-4 py-2.5 text-xs font-extrabold uppercase tracking-[0.09em] text-stone-600 dark:border-white/10 dark:bg-white/[0.07] dark:text-[#d6d6d8] sm:px-5">{group.title}</th>
                  </tr>
                  {group.rows.map((row) => (
                    <tr key={row.feature} data-comparison-feature={row.feature}>
                      <th scope="row" className={`border-b border-stone-200 px-4 py-3.5 font-semibold leading-5 dark:border-white/10 sm:px-5 ${ink}`}>{row.feature}</th>
                      {plans.map((plan) => (
                        <td key={plan.planKey} data-comparison-plan={plan.planKey} className={`border-b border-stone-200 px-4 py-3.5 text-center font-medium dark:border-white/10 ${ink}`}>
                          <PlanComparisonCell value={row.values[plan.planKey]} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        </div>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>What you pay beyond the monthly price.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>One fee, charged once, on plans that send texts. Text and voice allowances are monthly.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-3">
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-xl font-bold ${ink}`}>One-time setup fee</h3>
            <p className={`mt-3 leading-7 ${body}`}>${setupFee}, once per business, when you activate paid SMS. It covers the carrier registration required before a business can send automated texts, and it is non-refundable once registration begins.</p>
            <Link href="/support/setup-fee" className={`${inlineLink} mt-5 inline-block text-sm underline underline-offset-4`}>What the setup fee covers</Link>
          </article>
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-xl font-bold ${ink}`}>SMS parts</h3>
            <p className={`mt-3 leading-7 ${body}`}>SMS + Web Chat includes {sms.includedSmsParts.toLocaleString("en-US")} SMS parts a month and Full Suite includes {full.includedSmsParts.toLocaleString("en-US")}. Long texts can use more than one part. If you use the full allowance, outbound texting pauses for the rest of that billing period unless you upgrade.</p>
          </article>
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-xl font-bold ${ink}`}>Voice minutes</h3>
            <p className={`mt-3 leading-7 ${body}`}>Full Suite includes {full.includedVoiceMinutes} voice minutes per billing month. Minutes reset each billing month and do not roll over. There are no automatic paid voice overages.</p>
          </article>
        </div>
      </section>

      <FeatureFaqs title="Pricing questions, answered." faqs={faqs} />
      <section className={`${tile} mb-4 p-6 sm:p-8`}>
        <h2 className="text-2xl font-bold">See it work before you choose.</h2>
        <p className={`mt-4 max-w-3xl leading-7 ${body}`}>Call the live <Link href="/ai-receptionist-for-small-business#voice-demo" className={`${inlineLink} underline`}>voice demo</Link>, read how <Link href="/missed-call-text-back" className={`${inlineLink} underline`}>missed-call text back</Link> works, or try the <Link href="/ai-chatbot-for-small-business" className={`${inlineLink} underline`}>website chatbot</Link>.</p>
      </section>
    </FeaturePage>
  );
}
