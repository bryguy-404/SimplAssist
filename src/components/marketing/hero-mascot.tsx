"use client";

import { useEffect, useRef, useState } from "react";
import MascotDot from "@/components/mascot/MascotDot";
import styles from "./hero-mascot.module.css";

// The homepage headline's "Stop losing", with the logo's orange dot standing in
// for the dot of the "i". On load the dot drops onto the "S", hops along the
// letters and lands on the "i". The words stay real page text.
//
// This file only runs the entrance: it measures where the landing letters are
// so the hops line up at any screen size. Once the dot is standing still, the
// shared MascotDot does the rest (blinking, watching the pointer, a small
// trick every few seconds).

// How long the entrance runs. Mirrors the duration in hero-mascot.module.css.
const ENTER_MS = 2600;
// Wait for the hero's own fade-in before the dot drops in.
const ENTER_DELAY_MS = 500;

// Where the dot's underside rests, in em above the baseline. Matches `.track`.
const REST_EM = 0.575;
// Used when the letter shapes cannot be measured: capital, x-height, ascender.
const FALLBACK_RISE_EM = [0.726, 0.55, 0.71];

function measureRise(letter: string, font: string, fontSize: number) {
  try {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return null;
    context.font = font;
    const rise = context.measureText(letter).actualBoundingBoxAscent;
    return Number.isFinite(rise) && rise > 0 ? rise / fontSize : null;
  } catch {
    return null;
  }
}

export function HeroMascotPhrase() {
  const phrase = useRef<HTMLSpanElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  // The dot stays calm (no tricks of its own) until it has landed.
  const [landed, setLanded] = useState(false);

  useEffect(() => {
    const root = phrase.current;
    if (!root || !track.current) return;
    if (typeof window.matchMedia !== "function" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let disposed = false;
    let entered = false;
    let landTimer: number | undefined;

    // Tell the CSS how far each landing letter is from the dot's resting spot.
    const measure = () => {
      const home = track.current?.getBoundingClientRect();
      if (!home || !home.width) return;
      const style = window.getComputedStyle(root);
      const fontSize = parseFloat(style.fontSize) || 16;
      const font = `${style.fontWeight} ${fontSize}px ${style.fontFamily}`;
      root.querySelectorAll<HTMLElement>("[data-land]").forEach((letter, index) => {
        const box = letter.getBoundingClientRect();
        const rise = measureRise(letter.textContent ?? "", font, fontSize) ??
          FALLBACK_RISE_EM[index] ?? 0.6;
        const dx = box.left + box.width / 2 - (home.left + home.width / 2);
        // Letters on another line (never expected) still get a sensible spot.
        const lineShift = Math.abs(box.top - home.top) > fontSize ? box.top - home.top : 0;
        const dy = lineShift + (REST_EM - rise) * fontSize + fontSize * 0.012;
        root.style.setProperty(`--x${index}`, `${dx.toFixed(1)}px`);
        root.style.setProperty(`--y${index}`, `${dy.toFixed(1)}px`);
      });
    };

    // Hide the dot until its entrance, then start once the font is in place so
    // the hops land on the real letter positions.
    root.dataset.act = "wait";
    const enter = () => {
      if (entered || disposed) return;
      entered = true;
      measure();
      root.dataset.act = "enter";
      landTimer = window.setTimeout(() => {
        delete root.dataset.act;
        setLanded(true);
      }, ENTER_MS + 60);
    };
    const enterTimer = window.setTimeout(() => {
      const fonts = document.fonts;
      if (fonts?.ready) fonts.ready.then(enter, enter);
      else enter();
    }, ENTER_DELAY_MS);
    // Never leave the dot hidden if the font promise stalls.
    const enterFallback = window.setTimeout(enter, ENTER_DELAY_MS + 1500);

    return () => {
      disposed = true;
      window.clearTimeout(enterTimer);
      window.clearTimeout(enterFallback);
      window.clearTimeout(landTimer);
      delete root.dataset.act;
    };
  }, []);

  /* Kept on one line: a line break between the letters would add a space. */
  return (
    <span ref={phrase} className={styles.phrase}>
      <span data-land="">S</span>to<span data-land="">p</span>{" "}
      <span className={styles.word}><span data-land="">l</span>os<span aria-hidden="true" className={styles.anchor}><span ref={track} className={styles.track}><span className={styles.runner}><span className={styles.hopper}><span className={styles.spinner}><MascotDot size="0.34em" calm={!landed} className={styles.face} /></span></span></span></span></span><span className={styles.stem}>i</span>ng</span>
    </span>
  );
}
