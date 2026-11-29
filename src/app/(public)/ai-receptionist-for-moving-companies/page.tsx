import Link from "next/link";
import {
  FeatureFaqs,
  FeaturePage,
  FeatureSteps,
  featureHeading,
  featureMetadata,
  sectionHeading,
} from "@/components/marketing/feature-page";
import { FullSuiteWaitlistButton } from "@/components/waitlist/FullSuiteWaitlistButton";
import { isPlanAvailable } from "@/lib/billing/planAvailability";
import { FULL_SUITE_USAGE_NOTE } from "@/lib/billing/fullSuitePresentation";
import { SETUP_FEE_CENTS, SUBSCRIPTION_PLANS } from "@/lib/stripe/config";
import { accentText, body, btnPrimary, btnSecondary, card, ink, inlineLink, tile } from "@/lib/theme-v2/theme";

const path = "/ai-receptionist-for-moving-companies";
const title = "AI Receptionist for Moving Companies | SimplAssist";
const smsPlan = SUBSCRIPTION_PLANS.sms_and_chat;
const fullPlan = SUBSCRIPTION_PLANS.full;
const setupFee = SETUP_FEE_CENTS / 100;
const description = `An AI receptionist and missed-call text back for moving companies. Capture quote requests while your crew is on a job. Plans from $${smsPlan.price}/month.`;

export const metadata = featureMetadata(path, title, description);

export default function MovingCompaniesPage() {
  const fullAvailable = isPlanAvailable("full");
  const smsParts = smsPlan.includedSmsParts.toLocaleString("en-US");
  const faqs = [
    {
      question: "How does an AI receptionist help a moving company?",
      answer: "Most new customers call for a quote, often while your crew is loading a truck. When a call reaches your SimplAssist number, Voice can answer using the services, service area, and FAQs you have saved, ask about the move, and collect the caller's contact details. Your team reviews the transcript and recording in the dashboard and follows up with an estimate.",
    },
    {
      question: "Can it give a caller a moving quote?",
      answer: "It can explain the pricing information you have saved, such as an hourly rate or a minimum. It does not calculate estimates, take an inventory, or issue binding quotes. Keep job-specific pricing with your team. If you use an online quote form, the voice assistant on Full Suite can offer to text callers your link with their permission. Sending the link does not submit a quote request.",
    },
    {
      question: "Can it book an in-home or virtual estimate?",
      answer: "With Google Calendar connected and booking enabled, SimplAssist can check available times and confirm an appointment with the caller. Use a calendar that reflects when your estimator is free. A calendar appointment does not reserve a move date, a crew, or a truck.",
    },
    {
      question: "Does it connect to my moving software?",
      answer: "No. SimplAssist does not read or update SmartMoving, Supermove, MoveitPro, or other moving CRM and dispatch systems. Leads and conversations are saved in your SimplAssist dashboard, and your team enters the job into your own system.",
    },
    {
      question: "What if a customer calls on moving day?",
      answer: "SimplAssist can take a message, but it does not transfer live calls, dispatch crews, or promise an urgent response. Give customers with a move in progress a direct line to your team, and say so in the business information you provide.",
    },
    {
      question: "Can callers text instead of talking?",
      answer: "Yes. With missed-call text back, a caller you can't answer gets a text from your SimplAssist number and can reply with their move details. On SMS + Web Chat and Full Suite, the AI can carry that text conversation using your saved business information.",
    },
    {
      question: "Can I keep the number on my trucks and website?",
      answer: "Yes. You do not need to port your number. If your phone company supports conditional call forwarding, your existing number rings your phone first and sends unanswered calls to your SimplAssist number. Forwarding is set up with your phone company and varies by provider, so make a test call. Texts from SimplAssist come from your SimplAssist number.",
    },
    {
      question: "How much does it cost for a moving company?",
      answer: `SMS + Web Chat is $${smsPlan.price}/month with missed-call text back, AI text conversations, website chat, and ${smsParts} SMS parts. Full Suite is $${fullPlan.price}/month and adds AI phone answering in English with ${fullPlan.includedVoiceMinutes} voice minutes per billing month${fullAvailable ? "" : "; it is currently coming soon"}. Paid SMS activation has a one-time $${setupFee} setup fee. There are no automatic paid voice overages.`,
    },
  ];

  return (
    <FeaturePage path={path} title={title} description={description} breadcrumb="Moving companies">
      <section className="grid items-start gap-10 pb-12 lg:grid-cols-[1.1fr_.9fr]">
        <div>
          <p className={`mb-4 text-sm font-bold ${accentText}`}>SIMPLASSIST FOR MOVERS</p>
          <h1 className={featureHeading}>An AI receptionist for <span className={accentText}>moving companies.</span></h1>
          <p className={`mt-6 text-2xl font-bold ${ink}`}>Catch the quote request while you&apos;re on the truck.</p>
          <p className={`mt-4 max-w-xl text-lg leading-8 ${body}`}>Someone planning a move calls for a quote. Your crew is carrying a couch down three flights of stairs. SimplAssist answers by phone or follows up by text, collects the details, and leaves the estimate to you.</p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link href="/ai-receptionist-for-small-business#voice-demo" className={btnPrimary}>Hear the live voice demo</Link>
            <a href="#quote-example" className={btnSecondary}>See a quote request</a>
          </div>
          <p className={`mt-4 text-sm leading-6 ${body}`}>Text back from ${smsPlan.price}/month. Phone answering in English on Full Suite at ${fullPlan.price}/month. ${setupFee} one-time setup fee.</p>
        </div>
        <aside className={`${card} p-6 sm:p-8`}>
          <h2 className="text-2xl font-bold">A first response while you work.</h2>
          <ul className={`mt-5 list-disc space-y-4 pl-5 leading-7 ${body}`}>
            <li>Answer questions about the moves you take and the areas you serve.</li>
            <li>Ask about the move and collect a callback number.</li>
            <li>Text a missed caller so they can reply with their details.</li>
            <li>Save every conversation for your team to review and quote.</li>
          </ul>
        </aside>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>The calls a moving company gets.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Give SimplAssist the answers you repeat on the phone, and it can share them when you can&apos;t pick up.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-3">
          {[
            { title: "Quote requests", text: "A caller wants a price for a two-bedroom move next month. SimplAssist can explain how your estimates work, collect the move date, the cities, and a callback number, and pass the request to your team." },
            { title: "“Do you handle this?”", text: "Long-distance moves, pianos, packing, storage, a single item across town. Save the services you offer and the ones you don't, so callers get a straight answer." },
            { title: "Calls that come in on a job", text: "Phones ring during a move, when nobody has a free hand. Callers can talk to SimplAssist or reply to a text without waiting on your voicemail." },
          ].map(({ title: heading, text }) => (
            <article key={heading} className={`${card} p-6 sm:p-8`}>
              <h3 className={`text-xl font-bold ${ink}`}>{heading}</h3>
              <p className={`mt-3 leading-7 ${body}`}>{text}</p>
            </article>
          ))}
        </div>
      </section>

      <section id="quote-example" className={`${card} scroll-mt-32 p-6 sm:p-10`}>
        <p className={`text-sm font-bold ${accentText}`}>ILLUSTRATIVE CONVERSATION</p>
        <h2 className={`${sectionHeading} mt-3`}>A quote request while the crew is loading.</h2>
        <div className="mt-8 grid gap-8 lg:grid-cols-[1.1fr_.9fr]">
          <div className="space-y-4">
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${ink}`}>Caller</p>
              <p className={`mt-2 leading-7 ${body}`}>&ldquo;Hi, I need a quote for moving a two-bedroom apartment on the 28th.&rdquo;</p>
            </div>
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${accentText}`}>SimplAssist</p>
              <p className={`mt-2 leading-7 ${body}`}>&ldquo;We can help with that. Which city are you moving from and to, and what&apos;s the best number for our team to reach you with an estimate?&rdquo;</p>
            </div>
          </div>
          <div>
            <h3 className={`text-xl font-bold ${ink}`}>What your team can review</h3>
            <p className={`mt-4 leading-7 ${body}`}>The saved conversation shows what the caller asked for and the details they shared: the date, the cities, the size of the home, and how to reach them. Your team calls back with an estimate.</p>
            <p className={`mt-4 text-sm leading-6 ${body}`}>This is a written example for a fictional moving company. It is not a customer recording, a quote, or a promise of a callback.</p>
          </div>
        </div>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>Phone answering, text back, or both.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Some callers want to explain their move out loud. Others would rather text the details between meetings. You can offer either.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>Text the callers you miss</h3>
            <p className={`mt-4 leading-7 ${body}`}>A missed caller gets a text from your SimplAssist number and replies with what they need. The AI can answer from your saved services and keep the conversation going until you step in.</p>
            <p className={`mt-4 text-sm font-semibold ${accentText}`}>SMS + Web Chat, ${smsPlan.price}/month</p>
            <Link href="/missed-call-text-back" className={`${inlineLink} mt-4 inline-block text-sm underline underline-offset-4`}>How missed-call text back works</Link>
          </article>
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>Answer the phone with AI</h3>
            <p className={`mt-4 leading-7 ${body}`}>SimplAssist Voice speaks with the caller, answers questions about your services, and collects their details. Calls are saved with a transcript and recording.</p>
            <p className={`mt-4 text-sm font-semibold ${accentText}`}>Full Suite, ${fullPlan.price}/month{fullAvailable ? "" : " · coming soon"}</p>
            <Link href="/ai-receptionist-for-small-business" className={`${inlineLink} mt-4 inline-block text-sm underline underline-offset-4`}>How the AI receptionist works</Link>
          </article>
        </div>
      </section>

      <FeatureSteps title="Set it up around how you quote." steps={[
        { title: "Add what you tell every caller", text: "Save the moves you take, your service area, how your estimates work, and any pricing you are comfortable sharing. Say which questions should wait for your team." },
        { title: "Point callers to your next step", text: "If you quote through a form on your website, add the link. If you book in-home or virtual estimates, connect Google Calendar and enable booking." },
        { title: "Test with real questions", text: "Call and text your number the way a customer would before you rely on it. Review saved conversations and keep your answers current as your services change." },
      ]} />

      <section className="grid gap-8 py-14 sm:py-20 lg:grid-cols-2">
        <div>
          <h2 className={sectionHeading}>Your team still runs the move.</h2>
          <p className={`mt-5 leading-7 ${body}`}>SimplAssist handles the first conversation. Your team handles the estimate, the inventory, scheduling crews and trucks, and the move itself.</p>
          <p className={`mt-4 leading-7 ${body}`}>Calendar booking uses Google Calendar, so it suits estimate appointments, not crew dispatch. SimplAssist does not connect to moving software, transfer live calls, or issue binding quotes.</p>
          <p className={`mt-5 leading-7 ${body}`}>Customers who find you online can ask questions through <Link href="/ai-chatbot-for-small-business" className={`${inlineLink} underline underline-offset-4`}>website chat</Link> as well.</p>
        </div>
        <div className={`${tile} p-6 sm:p-8`}>
          <p className={`text-sm font-bold ${accentText}`}>FULL SUITE{fullAvailable ? "" : " · COMING SOON"}</p>
          <p className={`mt-3 text-5xl font-extrabold tracking-tight ${ink}`}>${fullPlan.price}<span className={`text-lg font-medium ${body}`}>/month</span></p>
          <p className={`mt-3 text-sm font-semibold ${accentText}`}>${setupFee} one-time SMS activation fee</p>
          <ul className={`my-6 space-y-3 leading-6 ${body}`}>
            <li>{fullPlan.includedVoiceMinutes} voice minutes per billing month</li>
            <li>{fullPlan.includedSmsParts.toLocaleString("en-US")} SMS parts per month</li>
            <li>Missed-call text back and AI text conversations</li>
            <li>Website chat, Google Calendar booking, transcripts, and recordings</li>
          </ul>
          {fullAvailable ? <Link href="/signup" className={btnPrimary}>Get started with Full Suite</Link> : <FullSuiteWaitlistButton className={btnPrimary} />}
          <p className={`mt-5 text-xs leading-5 ${body}`}>{FULL_SUITE_USAGE_NOTE}</p>
          <Link href="/pricing" className={`${inlineLink} mt-5 inline-block underline underline-offset-4`}>Compare all plans</Link>
        </div>
      </section>

      <FeatureFaqs title="Questions moving companies ask." faqs={faqs} />
      <section className={`${tile} mb-4 p-6 sm:p-8`}>
        <h2 className="text-2xl font-bold">Hear SimplAssist before you choose.</h2>
        <p className={`mt-4 max-w-3xl leading-7 ${body}`}>Our live demo answers questions about SimplAssist. Ask about setup, phone answering, or pricing, then ask a follow-up. Your own assistant uses your business information.</p>
        <Link href="/ai-receptionist-for-small-business#voice-demo" className={`${btnPrimary} mt-6`}>Try the voice demo</Link>
      </section>
    </FeaturePage>
  );
}
