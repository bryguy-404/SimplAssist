"use client";

import { useRef, useState } from "react";
import MascotDot, { type MascotAntic, type MascotMood } from "@/components/mascot/MascotDot";
import { body, btnSecondaryCompact, card, ink } from "@/lib/theme-v2/theme";

// How long each trick lasts; mirrors ANTICS in MascotDot.tsx.
const ANTICS: Record<MascotAntic, number> = {
  hop: 700, bounce: 1000, peek: 1500, joy: 1100, tilt: 1300, spin: 900,
};
const ANTIC_LABELS: Record<MascotAntic, string> = {
  hop: "Hop", bounce: "Double bounce", peek: "Look around",
  joy: "Happy squint", tilt: "Head tilt", spin: "Spin",
};
const MOODS: MascotMood[] = ["idle", "listening", "curious", "thinking", "happy", "worried"];

export function MascotDotPreview() {
  const [antic, setAntic] = useState<MascotAntic | "">("");
  const [mood, setMood] = useState<MascotMood>("idle");
  const timer = useRef<number | undefined>(undefined);

  const play = (name: MascotAntic) => {
    window.clearTimeout(timer.current);
    setMood("idle");
    // Clear first so the same trick can be replayed.
    setAntic("");
    window.requestAnimationFrame(() => {
      setAntic(name);
      timer.current = window.setTimeout(() => setAntic(""), ANTICS[name]);
    });
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <section className={`${card} p-6`}>
        <h1 className={`text-lg font-semibold ${ink}`}>Mascot dot</h1>
        <p className={`mt-1 text-sm ${body}`}>
          Left alone it bobs, blinks, watches the pointer and does one small thing every 5 to 9
          seconds. Point at a dot to make it hop.
        </p>
        {/* Top padding leaves room for the highest hop (about a third of the dot). */}
        <div className="mt-6 flex items-end gap-10 pt-12">
          <MascotDot size={32} />
          <MascotDot size={64} />
          <MascotDot size={120} />
        </div>
      </section>

      <section className={`${card} p-6`}>
        <h2 className={`text-base font-semibold ${ink}`}>Play one now</h2>
        <div className="mt-6 flex items-end gap-8 pt-12">
          <MascotDot size={120} mood={mood} antic={antic} calm />
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              {(Object.keys(ANTICS) as MascotAntic[]).map((name) => (
                <button key={name} type="button" className={btnSecondaryCompact} onClick={() => play(name)}>
                  {ANTIC_LABELS[name]}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              {MOODS.map((name) => (
                <button key={name} type="button" className={btnSecondaryCompact}
                  aria-pressed={mood === name} onClick={() => setMood(name)}>
                  Mood: {name}
                </button>
              ))}
            </div>
            <p className={`text-xs ${body}`}>Moods other than idle are kept for later use.</p>
          </div>
        </div>
      </section>
    </div>
  );
}
