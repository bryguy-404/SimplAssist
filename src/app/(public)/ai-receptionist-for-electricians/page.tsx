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

const path = "/ai-receptionist-for-electricians";
const title = "AI Receptionist for Electricians | SimplAssist";
const smsPlan = SUBSCRIPTION_PLANS.sms_and_chat;
const fullPlan = SUBSCRIPTION_PLANS.full;
const setupFee = SETUP_FEE_CENTS / 100;
const description = `An AI receptionist and missed-call text back for electricians. Capture service calls and estimate requests while you're on a job. Plans from $${smsPlan.price}/month.`;

export const metadata = featureMetadata(path, title, description);

export default function ElectriciansPage() {
  const fullAvailable = isPlanAvailable("full");
  const smsParts = smsPlan.includedSmsParts.toLocaleString("en-US");
  const faqs = [
    {
      question: "How does an AI receptionist help an electrician?",
      answer: "Electricians often can't pick up mid-job. When a call reaches your SimplAssist number, Voice can answer using the services, service area, and FAQs you have saved, ask what the caller needs, and collect their contact details. Your team reviews the transcript and recording in the dashboard, then calls back, prepares an estimate, or arranges a visit.",
    },
    {
      question: "Will it tell a caller what is wrong or whether something is safe?",
      answer: "No. SimplAssist does not diagnose electrical problems or judge whether a situation is safe. It collects what the caller describes and passes it to your team. Keep troubleshooting, safety decisions, and anything that depends on seeing the job with a licensed electrician.",
    },
    {
      question: "What happens with an electrical emergency?",
      answer: "SimplAssist can collect a caller's request, but it does not dispatch electricians, transfer live calls, or promise an urgent response. Keep your established emergency contact route available and state it clearly in the business information you provide. Do not use AI call intake as an emergency response service.",
    },
    {
      question: "Can it quote a panel upgrade or an EV charger install?",
      answer: "It can explain the prices you have supplied, such as a service-call fee or whether estimates are free. Keep job-specific quotes with your team. If a price depends on a site visit, say so in your saved FAQs so the assistant explains the next step and does not promise a number.",
    },
    {
      question: "Can it book an estimate or a service visit?",
      answer: "With Google Calendar connected and booking enabled, SimplAssist can check available appointment times and confirm a booking with the caller. Use a calendar that reflects the appointments your team can offer. It does not read or update ServiceTitan, Housecall Pro, Jobber, or other field-service schedules, and a calendar booking does not assign an electrician.",
    },
    {
      question: "What if the caller would rather text?",
      answer: "With missed-call text back, a caller you can't answer gets a text from your SimplAssist number and can reply with what they need. On SMS + Web Chat and Full Suite, the AI can carry that text conversation using your saved business information, and you can step in at any point.",
    },
    {
      question: "Can I keep the number on my van and my website?",
      answer: "Yes. You do not need to port your number. If your phone company supports conditional call forwarding, your existing number rings your phone first and sends unanswered calls to your SimplAssist number. Forwarding is set up with your phone company and varies by provider, so make a test call. Texts from SimplAssist come from your SimplAssist number.",
    },
    {
      question: "How much does it cost for an electrical contractor?",
      answer: `SMS + Web Chat is $${smsPlan.price}/month with missed-call text back, AI text conversations, website chat, and ${smsParts} SMS parts. Full Suite is $${fullPlan.price}/month and adds AI phone answering in English with ${fullPlan.includedVoiceMinutes} voice minutes per billing month${fullAvailable ? "" : "; it is currently coming soon"}. Paid SMS activation has a one-time $${setupFee} setup fee. There are no automatic paid voice overages.`,
    },
  ];

  return (
    <FeaturePage path={path} title={title} description={description} breadcrumb="Electricians">
      <section className="grid items-start gap-10 pb-12 lg:grid-cols-[1.1fr_.9fr]">
        <div>
          <p className={`mb-4 text-sm font-bold ${accentText}`}>SIMPLASSIST FOR ELECTRICIANS</p>
          <h1 className={featureHeading}>An AI receptionist for <span className={accentText}>electricians.</span></h1>
          <p className={`mt-6 text-2xl font-bold ${ink}`}>Take the call while your hands are in a panel.</p>
          <p className={`mt-4 max-w-xl text-lg leading-8 ${body}`}>A homeowner calls about an EV charger. You&apos;re on a ladder with the power off and a customer waiting. SimplAssist answers by phone or follows up by text, collects the job details, and leaves the estimate and the electrical judgment to you.</p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link href="/ai-receptionist-for-small-business#voice-demo" className={btnPrimary}>Hear the live voice demo</Link>
            <a href="#service-example" className={btnSecondary}>See a service request</a>
          </div>
          <p className={`mt-4 text-sm leading-6 ${body}`}>Text back from ${smsPlan.price}/month. Phone answering in English on Full Suite at ${fullPlan.price}/month. ${setupFee} one-time setup fee.</p>
        </div>
        <aside className={`${card} p-6 sm:p-8`}>
          <h2 className="text-2xl font-bold">A first response while you work.</h2>
          <ul className={`mt-5 list-disc space-y-4 pl-5 leading-7 ${body}`}>
            <li>Answer questions about the work you take and the areas you serve.</li>
            <li>Ask what the caller needs and collect a callback number.</li>
            <li>Text a missed caller so they can reply with the details.</li>
            <li>Save every conversation for your team to review.</li>
          </ul>
        </aside>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>The calls an electrician gets.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Give SimplAssist the answers you repeat on the phone, and it can share them when you can&apos;t pick up.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-3">
          {[
            { title: "Planned work", text: "An EV charger, a panel upgrade, circuits for a remodel, new lighting. SimplAssist can confirm the work you take, collect the address and what the caller wants done, and pass the request to your team for an estimate." },
            { title: "Something stopped working", text: "A breaker that keeps tripping, dead outlets, lights that flicker. SimplAssist writes down what the caller describes and how to reach them. It does not troubleshoot or say what the cause is." },
            { title: "“Are you licensed?”", text: "Licensing, insurance, permits, residential or commercial, how far you travel. Save the answers you give every week so callers hear them without waiting for a callback." },
          ].map(({ title: heading, text }) => (
            <article key={heading} className={`${card} p-6 sm:p-8`}>
              <h3 className={`text-xl font-bold ${ink}`}>{heading}</h3>
              <p className={`mt-3 leading-7 ${body}`}>{text}</p>
            </article>
          ))}
        </div>
      </section>

      <section id="service-example" className={`${card} scroll-mt-32 p-6 sm:p-10`}>
        <p className={`text-sm font-bold ${accentText}`}>ILLUSTRATIVE CONVERSATION</p>
        <h2 className={`${sectionHeading} mt-3`}>An install request while you&apos;re on a job.</h2>
        <div className="mt-8 grid gap-8 lg:grid-cols-[1.1fr_.9fr]">
          <div className="space-y-4">
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${ink}`}>Caller</p>
              <p className={`mt-2 leading-7 ${body}`}>&ldquo;I just bought an electric car and need a charger put in my garage. Is that something you do?&rdquo;</p>
            </div>
            <div className={`${tile} p-5`}>
              <p className={`text-sm font-bold ${accentText}`}>SimplAssist</p>
              <p className={`mt-2 leading-7 ${body}`}>&ldquo;Yes, we install home EV chargers. What&apos;s the address for the job, and what&apos;s the best number for our electrician to reach you about an estimate?&rdquo;</p>
            </div>
          </div>
          <div>
            <h3 className={`text-xl font-bold ${ink}`}>What your team can review</h3>
            <p className={`mt-4 leading-7 ${body}`}>The saved conversation shows the work the caller asked about, the address, and how to reach them. Your electrician calls back to ask about the panel and the run, then prices the job.</p>
            <p className={`mt-4 text-sm leading-6 ${body}`}>This is a written example for a fictional electrical contractor. It is not a customer recording, an estimate, or a promise of a callback.</p>
          </div>
        </div>
      </section>

      <section className="py-14 sm:py-20">
        <h2 className={sectionHeading}>Urgent calls need a person.</h2>
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-xl font-bold ${ink}`}>What SimplAssist does</h3>
            <p className={`mt-3 leading-7 ${body}`}>It takes down the caller&apos;s request and contact details and can share the instructions you have saved, such as an after-hours number. The conversation is in your dashboard when you next check it.</p>
          </article>
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-xl font-bold ${ink}`}>What it does not do</h3>
            <p className={`mt-3 leading-7 ${body}`}>It does not dispatch an electrician, transfer the call to you, or decide whether something is dangerous. Keep your own emergency contact route in place, and do not rely on SimplAssist as an emergency line.</p>
          </article>
        </div>
      </section>

      <section className="pb-14 sm:pb-20">
        <h2 className={sectionHeading}>Phone answering, text back, or both.</h2>
        <p className={`mt-5 max-w-3xl leading-7 ${body}`}>Start with texting the callers you miss, or have the phone answered for you. Both use the same saved business information.</p>
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <article className={`${card} p-6 sm:p-8`}>
            <h3 className={`text-2xl font-bold ${ink}`}>Text the callers you miss</h3>
            <p className={`mt-4 leading-7 ${body}`}>A missed caller gets a text from your SimplAssist number and replies with what they need. The AI can answer from your saved services, and you can take over the thread between jobs.</p>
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

      <FeatureSteps title="Set it up around the work you take." steps={[
        { title: "List what you do and don't do", text: "Save the work you take, such as service calls, panel upgrades, EV chargers, or commercial jobs, along with your service area. Say which questions should wait for an electrician." },
        { title: "Explain how you price", text: "Add your service-call fee, whether estimates are free, and which jobs need a site visit first. If you book estimate visits, connect Google Calendar and enable booking." },
        { title: "Test with real questions", text: "Call and text your number the way a customer would before you rely on it. Review saved conversations and keep your answers current as your services change." },
      ]} />

      <section className="grid gap-8 py-14 sm:py-20 lg:grid-cols-2">
        <div>
          <h2 className={sectionHeading}>The electrician still makes the call.</h2>
          <p className={`mt-5 leading-7 ${body}`}>SimplAssist handles the first conversation. Diagnosis, load calculations, permits, estimates, and scheduling your crew stay with you.</p>
          <p className={`mt-4 leading-7 ${body}`}>Calendar booking uses Google Calendar. SimplAssist does not connect to field-service software, transfer live calls, or dispatch.</p>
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

      <FeatureFaqs title="Questions electricians ask." faqs={faqs} />
      <section className={`${tile} mb-4 p-6 sm:p-8`}>
        <h2 className="text-2xl font-bold">Hear SimplAssist before you choose.</h2>
        <p className={`mt-4 max-w-3xl leading-7 ${body}`}>Our live demo answers questions about SimplAssist. Ask about setup, phone answering, or pricing, then ask a follow-up. Your own assistant uses your business information.</p>
        <Link href="/ai-receptionist-for-small-business#voice-demo" className={`${btnPrimary} mt-6`}>Try the voice demo</Link>
      </section>
    </FeaturePage>
  );
}
