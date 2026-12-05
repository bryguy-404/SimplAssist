"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import MascotDot from "@/components/mascot/MascotDot";
import styles from "./hero-mascot.module.css";

// A headline phrase with the logo's orange dot standing in for the dot of an
// "i". On load the dot drops onto a letter, hops along two more and lands on
// the "i". The words stay real page text.
//
// The homepage uses HeroMascotPhrase ("Stop losing"). Feature pages use
// MascotWord, which puts the dot on any single word of their own headline.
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

// Used when a letter's shape cannot be measured: capital, ascender, x-height.
function fallbackRise(letter: string) {
  if (/[A-Z]/.test(letter)) return 0.726;
  if (/[bdfhklt]/.test(letter)) return 0.71;
  return 0.55;
}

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

// Letters whose ink reaches the dot's height right beside the "i".
const TALL_ON_RIGHT = /[A-Zdl]/;
const TALL_ON_LEFT = /[A-Zbhkl]/;

// Runs the entrance for one phrase. The three landing letters are marked
// data-land="0", "1" and "2" in hop order, which need not be reading order.
// Returns true once the dot is standing on the "i".
function useMascotEntrance(
  phrase: RefObject<HTMLSpanElement | null>,
  track: RefObject<HTMLSpanElement | null>,
) {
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
      root.querySelectorAll<HTMLElement>("[data-land]").forEach((letter) => {
        const index = Number(letter.dataset.land);
        const text = letter.textContent ?? "";
        const box = letter.getBoundingClientRect();
        const rise = measureRise(text, font, fontSize) ?? fallbackRise(text);
        const dx = box.left + box.width / 2 - (home.left + home.width / 2);
        // Letters on another line (never expected) still get a sensible spot.
        const lineShift = Math.abs(box.top - home.top) > fontSize ? box.top - home.top : 0;
        const dy = lineShift + (REST_EM - rise) * fontSize + fontSize * 0.012;
        root.style.setProperty(`--x${index}`, `${dx.toFixed(1)}px`);
        root.style.setProperty(`--y${index}`, `${dy.toFixed(1)}px`);
        // The last leap turns the way the dot is travelling.
        if (index === 2) root.style.setProperty("--spin", dx > 0 ? "-360deg" : "360deg");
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
  }, [phrase, track]);

  return landed;
}

// The "i" itself: its own dot is clipped off and the mascot rests in its place.
function MascotI({ track, landed }: { track: RefObject<HTMLSpanElement | null>; landed: boolean }) {
  /* Kept on one line: a line break between the letters would add a space. */
  return (
    <><span aria-hidden="true" className={styles.anchor}><span ref={track} className={styles.track}><span className={styles.runner}><span className={styles.hopper}><span className={styles.spinner}><MascotDot size="0.34em" calm={!landed} className={styles.face} /></span></span></span></span></span><span className={styles.stem}>i</span></>
  );
}

export function HeroMascotPhrase() {
  const phrase = useRef<HTMLSpanElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  const landed = useMascotEntrance(phrase, track);

  /* Kept on one line: a line break between the letters would add a space. */
  return (
    <span ref={phrase} className={styles.phrase}>
      <span data-land="0">S</span>to<span data-land="1">p</span>{" "}
      <span className={styles.word}><span data-land="2">l</span>os<MascotI track={track} landed={landed} />ng</span>
    </span>
  );
}

/** One headline word with the mascot as the dot of its "i".
 *  `dot` is the position of that "i" in the word (counting from 0) and `hops`
 *  are the three letters the dot lands on first, in hop order. Hops may run
 *  right to left, as in "Missed", where the "i" is the second letter. */
export function MascotWord({ word, dot, hops }: {
  word: string;
  dot: number;
  hops: readonly [number, number, number];
}) {
  const phrase = useRef<HTMLSpanElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  const landed = useMascotEntrance(phrase, track);

  // An array of letters renders with no whitespace between them.
  const letters: ReactNode[] = Array.from(word, (letter, index) => {
    if (index === dot) return <MascotI key={index} track={track} landed={landed} />;
    const order = hops.indexOf(index);
    // The dot is wider than the "i", so a tall neighbour gets a hair of room.
    const room = index === dot - 1 && TALL_ON_RIGHT.test(letter) ? styles.roomAfter
      : index === dot + 1 && TALL_ON_LEFT.test(letter) ? styles.roomBefore : undefined;
    if (order < 0 && !room) return letter;
    return <span key={index} data-land={order < 0 ? undefined : order} className={room}>{letter}</span>;
  });

  return (
    <span ref={phrase} className={styles.phrase}>
      <span className={styles.word}>{letters}</span>
    </span>
  );
}
