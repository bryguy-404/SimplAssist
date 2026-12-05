"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowUp, ArrowUpRight, AudioLines, BatteryFull, CalendarCheck2,
  Check, ChevronRight, MessageCircle, MoreHorizontal, Phone,
  PhoneIncoming, PhoneMissed, Plus, Signal, Wifi,
} from "lucide-react";
import { buildMissedCallSmsCopy } from "@/lib/messaging/complianceCopy";
import styles from "./hero-demo.module.css";

/** A clay-like device around the original, scripted conversation demo.
 * The shell stays still as messages and outcome cards change. Reduced motion
 * shows the completed first conversation; otherwise the demo loops automatically.
 *
 * The homepage plays a mix of channels. Each feature page passes a `variant`
 * so its demo only shows the channel that page is about.
 */

type Sender = "banner" | "ai" | "customer";
type Message = { from: Sender; text: string };
type Channel = "missed-call" | "web-chat" | "voice";

type Conversation = {
  channel: Channel;
  business: string;
  initials: string;
  /** Shown in the status bar and above the conversation, e.g. "9:41 AM". */
  time: string;
  script: Message[];
  /** Customer shown in the incoming enquiry and booking cards. */
  lead: { name: string };
  /** The booking card, and the last step of the progress line. */
  outcome: { title: string; slot: string; done: string };
};

const CHANNELS = {
  "missed-call": { source: "Missed call", engaged: "Replied", Icon: PhoneMissed },
  "web-chat": { source: "Website chat", engaged: "Replied", Icon: MessageCircle },
  voice: { source: "Incoming call", engaged: "Answered", Icon: PhoneIncoming },
} as const;

/** The first text is the one the product really sends, without its footer. */
const missedCallText = (business: string) => buildMissedCallSmsCopy(business).en.split("\n\n")[0];

const HOME_CONVERSATIONS: Conversation[] = [
  {
    channel: "missed-call",
    business: "Manny's Plumbing",
    initials: "MP",
    time: "9:41 AM",
    lead: { name: "Sarah M." },
    outcome: { title: "Job booked", slot: "Tuesday, 9:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "Missed call from Sarah — new customer" },
      {
        from: "ai",
        text: "Hi Sarah! This is the assistant at Manny's Plumbing — sorry we missed your call. How can we help?",
      },
      { from: "customer", text: "My water heater is leaking. Can someone come out this week?" },
      {
        from: "ai",
        text: "We can help with that! We have Tuesday 9 AM or Wednesday 2 PM — which works better?",
      },
      { from: "customer", text: "Tuesday works!" },
      { from: "ai", text: "You're booked for Tuesday at 9 AM ✅ We'll text you a reminder." },
    ],
  },
  {
    channel: "missed-call",
    business: "Summit Auto Repair",
    initials: "SA",
    time: "9:41 AM",
    lead: { name: "Mike R." },
    outcome: { title: "Job booked", slot: "Tomorrow, 8:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "Missed call from Mike — new customer" },
      {
        from: "ai",
        text: "Hi Mike! Summit Auto Repair's assistant here — sorry we missed you. What can we help with?",
      },
      { from: "customer", text: "My check engine light came on. How much is a diagnostic?" },
      {
        from: "ai",
        text: "Diagnostics are $89, applied to the repair if you book with us. Want to bring it in tomorrow morning?",
      },
      { from: "customer", text: "Yeah, 8 AM if you have it." },
      { from: "ai", text: "You're set for 8 AM tomorrow ✅ We'll text a reminder tonight." },
    ],
  },
  {
    channel: "web-chat",
    business: "GreenScape Lawn Care",
    initials: "GL",
    time: "7:42 PM",
    lead: { name: "Jessica L." },
    outcome: { title: "Quote scheduled", slot: "Thursday, 1–4 PM", done: "Quote set" },
    script: [
      { from: "banner", text: "New website chat — Jessica, 7:42 PM" },
      { from: "ai", text: "Hi! Thanks for reaching out to GreenScape 🌱 How can we help?" },
      { from: "customer", text: "Do you do weekly mowing? I need someone starting this month." },
      {
        from: "ai",
        text: "We do! We have weekly and biweekly plans. Can we schedule a free quote visit this week?",
      },
      { from: "customer", text: "Thursday afternoon?" },
      { from: "ai", text: "Thursday between 1–4 PM it is ✅ Our team will confirm by text in the morning." },
    ],
  },
];

// Feature pages: one channel each. These stay inside what that page promises,
// so no text reminders, and the missed-call opener is the real template.
const MISSED_CALL_CONVERSATIONS: Conversation[] = [
  {
    channel: "missed-call",
    business: "Manny's Plumbing",
    initials: "MP",
    time: "9:41 AM",
    lead: { name: "Sarah M." },
    outcome: { title: "Job booked", slot: "Tuesday, 9:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "Missed call from Sarah — new customer" },
      { from: "ai", text: missedCallText("Manny's Plumbing") },
      { from: "customer", text: "My water heater is leaking. Can someone come out this week?" },
      { from: "ai", text: "We can help with that! We have Tuesday 9 AM or Wednesday 2 PM — which works better?" },
      { from: "customer", text: "Tuesday works!" },
      { from: "ai", text: "You're booked for Tuesday at 9 AM ✅ See you then." },
    ],
  },
  {
    channel: "missed-call",
    business: "Summit Auto Repair",
    initials: "SA",
    time: "2:15 PM",
    lead: { name: "Mike R." },
    outcome: { title: "Job booked", slot: "Tomorrow, 8:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "Missed call from Mike — new customer" },
      { from: "ai", text: missedCallText("Summit Auto Repair") },
      { from: "customer", text: "My check engine light came on. How much is a diagnostic?" },
      { from: "ai", text: "Diagnostics are $89, applied to the repair if you book with us. Want to bring it in tomorrow morning?" },
      { from: "customer", text: "Yeah, 8 AM if you have it." },
      { from: "ai", text: "You're set for 8 AM tomorrow ✅ See you then." },
    ],
  },
];

const WEB_CHAT_CONVERSATIONS: Conversation[] = [
  {
    channel: "web-chat",
    business: "GreenScape Lawn Care",
    initials: "GL",
    time: "7:42 PM",
    lead: { name: "Jessica L." },
    outcome: { title: "Quote scheduled", slot: "Thursday, 1–4 PM", done: "Quote set" },
    script: [
      { from: "banner", text: "New website chat — Jessica, 7:42 PM" },
      { from: "ai", text: "Hi! Thanks for reaching out to GreenScape 🌱 How can we help?" },
      { from: "customer", text: "Do you do weekly mowing? I need someone starting this month." },
      { from: "ai", text: "We do! We have weekly and biweekly plans. Can we schedule a free quote visit this week?" },
      { from: "customer", text: "Thursday afternoon?" },
      { from: "ai", text: "Thursday between 1–4 PM it is ✅ You're on our calendar." },
    ],
  },
  {
    channel: "web-chat",
    business: "Summit Auto Repair",
    initials: "SA",
    time: "12:15 PM",
    lead: { name: "Mike R." },
    outcome: { title: "Visit booked", slot: "Tomorrow, 8:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "New website chat — Mike, 12:15 PM" },
      { from: "ai", text: "Hi! Thanks for visiting Summit Auto Repair. What can we help with?" },
      { from: "customer", text: "My check engine light came on. How much is a diagnostic?" },
      { from: "ai", text: "Diagnostics are $89, applied to the repair if you book with us. Want to bring it in tomorrow morning?" },
      { from: "customer", text: "Yeah, 8 AM if you have it." },
      { from: "ai", text: "You're set for 8 AM tomorrow ✅ See you then." },
    ],
  },
];

// Spoken calls, shown as the transcript. The greeting follows the wording the
// voice assistant is given (lib/voice/conversationStyle.ts), and each call
// confirms the details before booking, as the product does.
const VOICE_CONVERSATIONS: Conversation[] = [
  {
    channel: "voice",
    business: "Summit Auto Repair",
    initials: "SA",
    time: "9:41 AM",
    lead: { name: "Mike R." },
    outcome: { title: "Visit booked", slot: "Tomorrow, 8:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "Incoming call from Mike — answered by SimplAssist" },
      { from: "ai", text: "Hi, thank you for calling! I'm Summit Auto Repair's AI assistant. How can I help you today?" },
      { from: "customer", text: "My check engine light came on. How much is a diagnostic?" },
      { from: "ai", text: "Diagnostics are $89, applied to the repair if you book with us. Would tomorrow morning work?" },
      { from: "customer", text: "Yeah, 8 AM if you have it." },
      { from: "ai", text: "To confirm, that's a diagnostic tomorrow at 8 AM. You're all set." },
    ],
  },
  {
    channel: "voice",
    business: "Brightside Plumbing",
    initials: "BP",
    time: "6:20 PM",
    lead: { name: "Sarah M." },
    outcome: { title: "Job booked", slot: "Tuesday, 9:00 AM", done: "Booked" },
    script: [
      { from: "banner", text: "Incoming call from Sarah — answered by SimplAssist" },
      { from: "ai", text: "Hi, thank you for calling! I'm Brightside Plumbing's AI assistant. How can I help you today?" },
      { from: "customer", text: "My water heater is leaking. Can someone come out this week?" },
      { from: "ai", text: "Sorry to hear that. We have Tuesday at 9 AM or Wednesday at 2 PM. Which works better?" },
      { from: "customer", text: "Tuesday works." },
      { from: "ai", text: "To confirm, that's Tuesday at 9 AM for a leaking water heater. You're booked." },
    ],
  },
];

export type HeroDemoVariant = "home" | "missed-call" | "web-chat" | "voice";

const VARIANTS: Record<HeroDemoVariant, { assistant: string; conversations: Conversation[] }> = {
  home: { assistant: "Your AI receptionist", conversations: HOME_CONVERSATIONS },
  "missed-call": { assistant: "Your AI assistant", conversations: MISSED_CALL_CONVERSATIONS },
  "web-chat": { assistant: "Your website chat", conversations: WEB_CHAT_CONVERSATIONS },
  voice: { assistant: "Your AI receptionist", conversations: VOICE_CONVERSATIONS },
};

function Bubble({ from, children }: { from: Sender; children: React.ReactNode }) {
  return (
    <div className={from === "banner" ? styles.banner : `${styles.bubble} ${from === "customer" ? styles.customer : styles.assistant}`}>
      {children}
    </div>
  );
}

function Enter({ children }: { children: React.ReactNode }) {
  return <div className={styles.messageEnter}><div>{children}</div></div>;
}

function TypingBubble({ from }: { from: "ai" | "customer" }) {
  return (
    <div className={`${styles.bubble} ${styles.typing} ${from === "customer" ? styles.customer : styles.assistant}`} aria-hidden="true">
      <span /><span /><span />
    </div>
  );
}

export function HeroDemo({ variant = "home" }: { variant?: HeroDemoVariant }) {
  const { assistant, conversations } = VARIANTS[variant];
  const [reduceMotion, setReduceMotion] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [visible, setVisible] = useState(0);
  const [typing, setTyping] = useState<"ai" | "customer" | null>(null);
  const [faded, setFaded] = useState(false);
  const chatWindowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = chatWindowRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = chatWindowRef.current;
    if (!el) return;
    let raf = 0;
    const start = performance.now();
    const pin = () => {
      el.scrollTop = el.scrollHeight;
      if (!reduceMotion && performance.now() - start < 650) raf = requestAnimationFrame(pin);
    };
    pin();
    return () => cancelAnimationFrame(raf);
  }, [visible, typing, activeIndex, reduceMotion]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduceMotion(mq.matches);
    const onChange = () => setReduceMotion(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (reduceMotion) {
      setActiveIndex(0);
      setVisible(conversations[0].script.length);
      setTyping(null);
      setFaded(false);
      return;
    }

    let alive = true;
    let timer = 0;
    // Count only active viewing time, so switching tabs doesn't
    // skip the conversation. Only one timeout is active at a time.
    const wait = (duration: number) => new Promise<void>((resolve) => {
      let remaining = duration;
      let previous = performance.now();
      const tick = () => {
        if (!alive) return;
        const now = performance.now();
        if (!document.hidden) remaining -= Math.min(now - previous, 120);
        previous = now;
        if (remaining <= 0) resolve();
        else timer = window.setTimeout(tick, 100);
      };
      timer = window.setTimeout(tick, 100);
    });

    async function run() {
      let index = 0;
      while (alive) {
        setActiveIndex(index);
        setVisible(1);
        setTyping(null);
        await wait(100);
        if (!alive) return;
        setFaded(false);
        const script = conversations[index].script;
        for (let i = 1; i < script.length; i++) {
          await wait(500 + Math.min(script[i - 1].text.length * 10, 900));
          if (!alive) return;
          const from = script[i].from as "ai" | "customer";
          setTyping(from);
          await wait(from === "ai" ? 1300 : 1050);
          if (!alive) return;
          setTyping(null);
          setVisible(i + 1);
        }
        await wait(4000);
        if (!alive) return;
        setFaded(true);
        await wait(700);
        if (!alive) return;
        index = (index + 1) % conversations.length;
      }
    }

    void run();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [reduceMotion, conversations]);

  const convo = conversations[activeIndex] ?? conversations[0];
  const { outcome } = convo;
  const channel = CHANNELS[convo.channel];
  const isCall = convo.channel === "voice";
  const booked = visible >= convo.script.length;
  const engaged = booked || typing !== null || visible >= 2;
  const SourceIcon = channel.Icon;

  return (
    <div className={styles.demo} data-reduced-motion={reduceMotion} role="group" aria-label="Animated example of an enquiry becoming a booking">
      <div className={styles.scene}>
        <div className={styles.backdrop} aria-hidden="true" />
        <div className={styles.floorShadow} aria-hidden="true" />
        <div className={styles.orbit} aria-hidden="true" />

        <div className={`${styles.notice} ${styles.incoming}`} data-faded={faded}>
          <span className={styles.sourceIcon}><SourceIcon size={20} strokeWidth={1.8} aria-hidden="true" /></span>
          <span><span className={styles.cardEyebrow}>A NEW OPPORTUNITY</span><strong>{channel.source}</strong><span className={styles.cardDetail}>{convo.lead.name} <span>· just now</span></span></span>
          <ArrowUpRight size={15} className={styles.noticeArrow} aria-hidden="true" />
        </div>

        <div className={styles.phonePosition}>
          <div className={styles.phone}>
            <span className={styles.sideButton} aria-hidden="true" />
            <span className={styles.powerButton} aria-hidden="true" />
            <div className={styles.phoneFace}>
              <div className={styles.screen}>
                <div className={styles.statusBar} aria-hidden="true">
                  <span>{convo.time.split(" ")[0]}</span><span className={styles.speaker} /><span className={styles.statusIcons}><Signal size={12} /><Wifi size={12} /><BatteryFull size={17} /></span>
                </div>
                <div className={styles.chatHeader}>
                  <ArrowLeft size={17} aria-hidden="true" />
                  <div className={styles.businessAvatar} aria-hidden="true">{convo.initials}</div>
                  <div className={styles.business} data-faded={faded}><strong>{convo.business}</strong><span><i /> {assistant}</span></div>
                  <MoreHorizontal size={19} aria-hidden="true" />
                </div>
                <div className={styles.conversation} data-faded={faded}>
                  <p className={styles.timestamp}>TODAY · {convo.time}</p>
                  <div ref={chatWindowRef} className={styles.messages} role="log" aria-live="off" aria-label="Example customer conversation">
                    <div className={styles.messageStack}>
                      {convo.script.slice(0, visible).map((message, i) => (
                        <Enter key={`${activeIndex}-${i}`}><Bubble from={message.from}>{message.text}</Bubble></Enter>
                      ))}
                      {typing && <Enter><TypingBubble from={typing} /></Enter>}
                    </div>
                  </div>
                  <div className={styles.delivery}>{isCall
                    ? booked ? <><Check size={11} /> Transcript saved</> : <><span className={styles.activeDot} /> {typing === "ai" ? "SimplAssist is speaking…" : "SimplAssist is listening"}</>
                    : booked ? <><Check size={11} /><Check size={11} /> Delivered</> : <><span className={styles.activeDot} /> {typing === "ai" ? "SimplAssist is replying…" : "SimplAssist is on it"}</>}</div>
                </div>
                <div className={styles.composer} aria-hidden="true">{isCall
                  ? <><AudioLines size={17} /><span>Voice call<Phone size={14} /></span></>
                  : <><Plus size={17} /><span>Message<ArrowUp size={14} /></span></>}</div>
                <div className={styles.homeIndicator} aria-hidden="true" />
              </div>
            </div>
          </div>
        </div>

        <div className={styles.handNote}>
          <span>Busy on the job?</span>
          <span>Let us book the next one.</span>
        </div>

        <div className={`${styles.notice} ${styles.booking}`} data-booked={booked && !faded} aria-hidden={!booked || faded}>
          <div className={styles.bookingTop}><span className={styles.calendarIcon}><CalendarCheck2 size={23} strokeWidth={1.7} aria-hidden="true" /></span><span className={styles.bookingCheck}><Check size={12} strokeWidth={3} aria-hidden="true" /> CONFIRMED</span></div>
          <strong>{outcome.title}<span className={styles.bookingDot}>.</span></strong>
          <span className={styles.bookingSlot}>{outcome.slot}</span>
        </div>
      </div>

      <div className={styles.caption}>
        <div className={styles.journey} aria-label="Demo progress">
          <span data-active={visible > 0}><SourceIcon size={13} aria-hidden="true" />{channel.source}</span><ChevronRight size={12} aria-hidden="true" />
          <span data-active={engaged}><MessageCircle size={13} aria-hidden="true" />{channel.engaged}</span><ChevronRight size={12} aria-hidden="true" />
          <span data-active={booked} className={styles.journeyBooked}><Check size={13} aria-hidden="true" />{outcome.done}</span>
        </div>
        {reduceMotion && <span className={styles.staticLabel}>Example conversation</span>}
      </div>
    </div>
  );
}
