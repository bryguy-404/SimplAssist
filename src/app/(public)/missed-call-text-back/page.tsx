import Link from "next/link";
import { MessageSquareText } from "lucide-react";
import {
  FeatureFaqs,
  FeaturePage,
  FeatureSteps,
  featureHeading,
  featureMetadata,
  sectionHeading,
} from "@/components/marketing/feature-page";
import { MascotWord } from "@/components/marketing/hero-mascot";
import { isPlanAvailable } from "@/lib/billing/planAvailability";
import { buildMissedCallSmsCopy } from "@/lib/messaging/complianceCopy";
import { SETUP_FEE_CENTS, SUBSCRIPTION_PLANS } from "@/lib/stripe/config";
import { HeroDemo } from "@/lib/theme-v2/hero-demo";
import { accentText, body, btnPrimary, btnSecondary, card, ink, inlineLink, tile } from "@/lib/theme-v2/theme";

const path = "/missed-call-text-back";
const title = "Missed Call Text Back: How It Works & Pricing | SimplAssist";
const smsPlan = SUBSCRIPTION_PLANS.sms_and_chat;
const fullPlan = SUBSCRIPTION_PLANS.full;
const setupFee = SETUP_FEE_CENTS / 100;
const description = `Missed call text back sends callers a text when you can't answer. See how it works with your existing number, what the text says, and plans from $${smsPlan.price}/month.`;

// The example uses the same template the product sends, so this page cannot
// drift from the real message. The business name is fictional.
const EXAMPLE_BUSINESS = "Northside Auto Care";
const [exampleMessage, exampleFooter] = buildMissedCallSmsCopy(EXAMPLE_BUSINESS).en.split("\n\n");

export const metadata = featureMetadata(path, title, description);

export default function MissedCallTextBackPage() {
  const fullAvailable = isPlanAvailable("full");
  const smsParts = smsPlan.includedSmsParts.toLocaleString("en-US");
  const faqs = [
    {
      question: "What is missed call text back?",
      answer: "Missed call text back is an automatic text message sent to someone whose call your business could not answer. Instead of reaching voicemail and calling the next business, the caller gets a text from you and can reply with what they need.",
    },
    {
      question: "Can I keep my existing business number?",
      answer: "Yes. You do not need to port your number. If your phone company supports conditional call forwarding, your existing number rings your phone first and sends the calls you don't answer to your assigned SimplAssist number. Forwarding is set up with your phone company, and support for it varies by provider and plan, so make a test call. Texts from SimplAssist come from your SimplAssist number, not your existing one.",
    },
    {
      question: "What does the missed-call text say?",
      answer: `The text names your business and invites the caller to reply. For a business called ${EXAMPLE_BUSINESS} it reads: “${exampleMessage}” It also carries the standard line about message rates and replying HELP or STOP. The text can be sent in English or Spanish, based on your language setting.`,
    },
    {
      question: "Does every missed call get a text?",
      answer: "No. Texting has to be approved by the carriers and your SimplAssist number has to be set up before any text is sent. A caller with a hidden or blocked caller ID cannot be texted, and no text goes out while texting on your account is paused. A caller who replies STOP is opted out of further texts.",
    },
    {
      question: "What happens when the caller replies?",
      answer: `The reply arrives in your SimplAssist inbox as a text conversation. On SMS + Web Chat and Full Suite, the AI can answer using your saved services, hours, and FAQs, and can help book an appointment when Google Calendar booking is connected and enabled. You can read every conversation and reply yourself.`,
    },
    {
      question: "How long does it take to get started?",
      answer: `U.S. carriers require every business to register before it can send automated texts. Most registrations are approved within a few business days of payment, though additional carrier review can sometimes take a few weeks. That timeline is set by the carriers. Texting goes live once approval and your phone-number assignment are complete.`,
    },
    {
      question: "How much does missed call text back cost?",
      answer: `SMS + Web Chat is $${smsPlan.price}/month with ${smsParts} included SMS parts, AI text conversations, website chat, and Google Calendar booking. There is a one-time $${setupFee} setup fee per business when you activate paid SMS, which covers carrier registration. Long texts can use more than one SMS part. Full Suite is $${fullPlan.price}/month and adds AI phone answering${fullAvailable ? "" : "; it is currently coming soon"}.`,
    },
    {
      question: "Should I use missed call text back or an AI receptionist?",
      answer: `They suit different callers. Missed call text back follows up by text after a call goes unanswered, which works well for customers who are happy to type. An AI receptionist speaks with the caller during the call. Full Suite includes both, and you choose how missed calls are handled.`,
    },
  ];

  return (
    <FeaturePage path={path} title={title} description={description} breadcrumb="Missed-call text back">
      <section className="grid items-center gap-10 pb-12 lg:grid-cols-[1.1fr_.9fr]">
        <div>
          <p className={`mb-4 text-sm font-bold ${accentText}`}>MISSED-CALL TEXT BACK</p>
          <h1 className={featureHeading}><MascotWord word="Missed" dot={1} hops={[5, 4, 3]} /> call text back for the calls you <span className={accentText}>can&apos;t answer.</span></h1>
          <p className={`mt-6 text-2xl font-bold ${ink}`}>A missed call doesn&apos;t have to be a lost customer.</p>
          <p className={`mt-4 max-w-xl text-lg leading-8 ${body}`}>When you&apos;re on a job, with a customer, or closed for the day, SimplAssist texts the caller for you. They reply with what they need, and the conversation lands in your inbox.</p>
          <div className="mt-7 flex flex-wrap gap-3"><Link href="/signup" className={btnPrimary}>Get started</Link><a href="#how-it-works" className={btnSecondary}>See how it works</a></div>
          <p className={`mt-4 text-sm leading-6 ${body}`}>SMS + Web Chat is ${smsPlan.price}/month with {smsParts} included SMS parts. ${setupFee} one-time setup fee for carrier registration.</p>
        </div>
        <figure>
          <HeroDemo variant="missed-call" />
          <figcaption className={`mx-auto mt-2 max-w-md text-center text-xs leading-5 ${body}`}>Illustrative example with fictional businesses. AI replies come from your saved business information, and booking requires a connected Google Calendar with booking enabled.</figcaption>
        </figure>
      </section>

      <section className="grid items-center gap-10 py-14 sm:py-20 lg:grid-cols-[1.1fr_.9fr]">
        <div>
          <h2 className={sectionHeading}>What is missed call text back?</h2>
          <p className={`mt-5 max-w-3xl text-lg leading-8 ${body}`}>Missed call text back is an automatic text message sent to someone whose call your business could not answer. The caller hears back from you by text and can reply with a question or a request, without calling again or leaving a voicemail you have to return later.</p>
          <p className={`mt-4 max-w-3xl leading-7 ${body}`}>It is built for businesses where the person who answers the phone is also the person doing the work. A text keeps the caller in a conversation with you while you finish what you&apos;re doing.</p>
        </div>
        <aside className={`${card} p-6 sm:p-8`}>
          <div className={`mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-orange-100 dark:bg-orange-400/10 ${accentText}`}><MessageSquareText aria-hidden="true" className="h-8 w-8" /></div>
          <h2 className="text-2xl font-bold">The text your caller gets.</h2>
          <div className={`${tile} mt-5 p-5`}>
            <p className={`leading-7 ${ink}`}>{exampleMessage}</p>
            <p className={`mt-3 text-xs leading-5 ${body}`}>{exampleFooter}</p>
          </div>
          <p className={`mt-5 text-sm leading-6 ${body}`}>Example for a fictional business. Your text uses your own business name and is sent from your SimplAssist number.</p>
        </aside>
      </section>

      <div id="how-it-works" className="scroll-mt-32">
        <FeatureSteps title="What happens after a missed call?" steps={[
          { title: "A call goes unanswered", text: "The call reaches your SimplAssist number, either directly or forwarded from your existing business line when you don't pick up." },
          { title: "The caller gets a text", text: "SimplAssist sends a text from your SimplAssist number that names your business and invites the caller to reply with what they need." },
          { title: "The conversation continues", text: "Replies arrive in your inbox. On SMS + Web Chat and Full Suite, the AI can answer from your business information and help book an appointment." },
        ]} />
      </div>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>Two ways to set up your number.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Every SMS account is assigned a local SimplAssist number as part of setup. You choose how calls reach it.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>Keep your existing number</h3>
            <p className={`mt-4 leading-7 ${body}`}>Customers keep calling the number they already know, and your phone rings like normal. If you don&apos;t pick up, your phone company passes the call to your SimplAssist number and the caller gets a text.</p>
            <p className={`mt-4 text-sm leading-6 ${body}`}>This uses conditional call forwarding, which is set up with your phone company and is not available on every provider or plan. Your settings page lists steps for the major carriers, and we can help you test it.</p>
          </article>
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>Use your SimplAssist number</h3>
            <p className={`mt-4 leading-7 ${body}`}>Give customers your SimplAssist number directly. Turn on &ldquo;Ring my phone first&rdquo; and calls ring your own phone so you can pick up. If you don&apos;t answer, SimplAssist follows up with the caller.</p>
            <p className={`mt-4 text-sm leading-6 ${body}`}>Either way, texts from SimplAssist come from your SimplAssist number, so replies stay in one conversation.</p>
          </article>
        </div>
      </section>

      <section id="text-example" className={`${card} scroll-mt-32 p-6 sm:p-10`}>
        <p className={`text-sm font-bold ${accentText}`}>ILLUSTRATIVE CONVERSATION</p>
        <h2 className={`${sectionHeading} mt-3`}>From a missed call to a booked visit.</h2>
        <div className="mt-8 grid gap-8 lg:grid-cols-[1.1fr_.9fr]">
          <div className="space-y-4">
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${accentText}`}>SimplAssist</p>
              <p className={`mt-2 leading-7 ${body}`}>{exampleMessage}</p>
            </div>
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${ink}`}>Caller</p>
              <p className={`mt-2 leading-7 ${body}`}>&ldquo;Hi, do you do brake inspections? Hoping to get in this week.&rdquo;</p>
            </div>
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${accentText}`}>SimplAssist</p>
              <p className={`mt-2 leading-7 ${body}`}>&ldquo;Yes, brake inspections are one of our services. We have openings Thursday at 10:00 AM or Friday at 2:00 PM. Would either work for you?&rdquo;</p>
            </div>
          </div>
          <div>
            <h3 className={`text-xl font-bold ${ink}`}>What makes the reply possible</h3>
            <p className={`mt-4 leading-7 ${body}`}>The first text is sent automatically. The AI reply comes from the services, hours, and FAQs you have saved, and the appointment times come from a connected Google Calendar with booking enabled. Without AI text conversations on your plan, the caller&apos;s reply waits in your inbox for you to answer.</p>
            <p className={`mt-4 text-sm leading-6 ${body}`}>This is a written example for a fictional business with brake inspections in its saved services. It is not a customer conversation or a confirmed appointment.</p>
          </div>
        </div>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>Before the first text: carrier registration.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>U.S. mobile carriers require every business to register who it is and what it sends before they will deliver its automated texts. Texts from unregistered numbers are filtered or blocked. This applies to every missed call text back service, not only SimplAssist.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-3">
          {[
            { title: "We file the registration", text: `You provide your business details during signup. The one-time $${setupFee} setup fee covers the registration and carrier review for your business.` },
            { title: "The carriers review it", text: "Most registrations are approved within a few business days of payment. Additional carrier review can sometimes take a few weeks, and that timeline is set by the carriers." },
            { title: "Texting goes live", text: "Once your registration is approved and your SimplAssist number is assigned, missed-call texts can start going out." },
          ].map(({ title: heading, text }) => (
            <article key={heading} className={`${card} p-6 sm:p-8`}>
              <h3 className={`text-xl font-bold ${ink}`}>{heading}</h3>
              <p className={`mt-3 leading-7 ${body}`}>{text}</p>
            </article>
          ))}
        </div>
        <Link href="/support/setup-fee" className={`${inlineLink} mt-6 inline-block underline underline-offset-4`}>Read what the setup fee covers and why registration is required</Link>
      </section>

      <section className="py-4 sm:py-8">
        <h2 className={sectionHeading}>Missed call text back or an AI receptionist?</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Both help with calls you can&apos;t take. The difference is whether the caller types or talks.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>Missed call text back</h3>
            <p className={`mt-4 leading-7 ${body}`}>The caller gets a text after the call goes unanswered and replies when it suits them. A good fit when your customers are comfortable texting and their questions can wait a few minutes.</p>
            <p className={`mt-4 text-sm font-semibold ${accentText}`}>Included in SMS + Web Chat, ${smsPlan.price}/month</p>
          </article>
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>AI receptionist</h3>
            <p className={`mt-4 leading-7 ${body}`}>SimplAssist Voice speaks with the caller during the call, answers questions, and collects their details. A good fit when callers want to explain what they need out loud.</p>
            <p className={`mt-4 text-sm font-semibold ${accentText}`}>Included in Full Suite, ${fullPlan.price}/month{fullAvailable ? "" : " · coming soon"}</p>
          </article>
        </div>
        <p className={`mt-5 leading-7 ${body}`}>Full Suite includes both, and you choose how missed calls are handled. <Link href="/ai-receptionist-for-small-business" className={`${inlineLink} underline underline-offset-4`}>See how the AI receptionist works</Link>.</p>
      </section>

      <section id="text-back-plan" className="grid scroll-mt-32 gap-8 py-14 sm:py-20 lg:grid-cols-2">
        <div>
          <h2 className={sectionHeading}>One plan for missed calls, texts, and website chat.</h2>
          <p className={`mt-5 leading-7 ${body}`}>SMS + Web Chat covers the customers who call and the ones who visit your website. Missed callers get a text, website visitors get a chat widget, and every conversation is in the same inbox.</p>
          <p className={`mt-4 leading-7 ${body}`}>There are no contracts, and you can cancel anytime. The setup fee is non-refundable once carrier registration begins, because it pays for that registration.</p>
          <Link href="/pricing" className={`${inlineLink} mt-6 inline-block underline underline-offset-4`}>Compare all plans</Link>
        </div>
        <div className={`${tile} p-6 sm:p-8`}>
          <p className={`text-sm font-bold ${accentText}`}>SMS + WEB CHAT</p>
          <p className={`mt-3 text-5xl font-extrabold tracking-tight ${ink}`}>${smsPlan.price}<span className={`text-lg font-medium ${body}`}>/month</span></p>
          <p className={`mt-3 text-sm font-semibold ${accentText}`}>${setupFee} one-time setup fee</p>
          <ul className={`my-6 space-y-3 leading-6 ${body}`}>
            <li>Automatic missed-call text back</li>
            <li>AI text conversations and a shared inbox</li>
            <li>Website chat widget with lead capture</li>
            <li>Google Calendar booking</li>
            <li>{smsParts} included SMS parts per month</li>
          </ul>
          <Link href="/signup" className={btnPrimary}>Get started</Link>
          <p className={`mt-5 text-xs leading-5 ${body}`}>Long texts can use multiple SMS parts. Texting requires an approved carrier registration and an assigned phone number.</p>
        </div>
      </section>

      <FeatureFaqs title="Missed call text back questions, answered." faqs={faqs} />
      <section className={`${tile} mb-4 p-6 sm:p-8`}>
        <h2 className="text-2xl font-bold">Reach customers the other ways they contact you.</h2>
        <p className={`mt-4 max-w-3xl leading-7 ${body}`}>Add a <Link href="/ai-chatbot-for-small-business" className={`${inlineLink} underline`}>website chatbot for small businesses</Link> for visitors who prefer to type, or let <Link href="/ai-receptionist-for-small-business" className={`${inlineLink} underline`}>SimplAssist Voice</Link> talk with callers on Full Suite.</p>
      </section>
    </FeaturePage>
  );
}
