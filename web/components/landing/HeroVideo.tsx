"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";
import { Play, Volume2 } from "lucide-react";

const VIDEO_ID = "5uVATMsty6E";
const THUMB = `https://i.ytimg.com/vi/${VIDEO_ID}/maxresdefault.jpg`;

/** youtube-nocookie embed URL. Autoplay is only allowed by browsers while muted. */
function embedSrc(muted: boolean) {
  const p = new URLSearchParams({
    autoplay: "1",
    mute: muted ? "1" : "0",
    loop: "1",
    playlist: VIDEO_ID, // loop=1 needs the playlist param for a single video
    playsinline: "1",
    rel: "0",
    modestbranding: "1",
    enablejsapi: "1", // lets the sound pill unmute in place over postMessage
  });
  if (typeof window !== "undefined") p.set("origin", window.location.origin);
  return `https://www.youtube-nocookie.com/embed/${VIDEO_ID}?${p.toString()}`;
}

/**
 * Product demo in a card frame under the hero CTAs. The 16:9 box is reserved up front (no layout shift);
 * until the hero is in view it shows the YouTube thumbnail, then swaps in a muted autoplaying iframe.
 * With prefers-reduced-motion nothing autoplays: the thumbnail waits for a click on the play button.
 */
export function HeroVideo() {
  const reduce = useReducedMotion();
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // null: not loaded yet; otherwise the iframe src (muted autoplay, or with sound after a click)
  const [src, setSrc] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (reduce || src) return;
    const el = boxRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSrc(embedSrc(true));
          io.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [reduce, src]);

  // A click is a user gesture, so playback with sound is allowed.
  const playWithSound = useCallback(() => {
    setMuted(false);
    setSrc(embedSrc(false));
  }, []);

  const unmute = useCallback(() => {
    const w = frameRef.current?.contentWindow;
    const send = (func: string, args: unknown[] = []) =>
      w?.postMessage(JSON.stringify({ event: "command", func, args }), "https://www.youtube-nocookie.com");
    if (w) {
      send("unMute");
      send("setVolume", [100]);
      send("playVideo");
    } else {
      setSrc(embedSrc(false));
    }
    setMuted(false);
  }, []);

  return (
    <figure className="relative mx-auto mt-12 w-full max-w-[960px] sm:mt-14">
      {/* soft brand glow behind the card */}
      <div
        aria-hidden
        className="pointer-events-none absolute -inset-x-6 -inset-y-4 -z-0 rounded-[32px] bg-brand/10 blur-3xl sm:-inset-x-10 sm:-inset-y-8"
      />
      <div className="relative rounded-[16px] border border-brand-line bg-brand p-1.5 shadow-[0_30px_60px_-30px_rgb(31_74_61/0.45),0_8px_24px_-12px_rgb(22_22_15/0.18)] sm:p-2">
        <div
          ref={boxRef}
          className="relative aspect-video w-full overflow-hidden rounded-[11px] bg-ink"
        >
          {src ? (
            <iframe
              ref={frameRef}
              src={src}
              title="Autorail demo video"
              loading="lazy"
              allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
              onLoad={() => setReady(true)}
              className="absolute inset-0 h-full w-full border-0"
            />
          ) : (
            <button
              type="button"
              onClick={playWithSound}
              className="group absolute inset-0 h-full w-full cursor-pointer"
              aria-label="Play the Autorail demo video"
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- external YouTube thumbnail, no next/image config needed */}
              <img
                src={THUMB}
                alt=""
                width={1280}
                height={720}
                decoding="async"
                className="absolute inset-0 h-full w-full object-cover"
              />
              <span className="absolute inset-0 bg-ink/10 transition-colors group-hover:bg-ink/20" aria-hidden />
              <span
                aria-hidden
                className="absolute left-1/2 top-1/2 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-brand text-white shadow-lift ring-4 ring-white/30 transition-transform group-hover:scale-105 sm:h-20 sm:w-20"
              >
                <Play className="ml-1 h-7 w-7 fill-current sm:h-8 sm:w-8" />
              </span>
            </button>
          )}
          {src && ready && muted && (
            <button
              type="button"
              onClick={unmute}
              className="absolute left-3 top-3 z-10 inline-flex items-center gap-1.5 rounded-full bg-ink/75 px-3 py-1.5 text-[13px] font-medium text-white shadow-lift backdrop-blur-sm transition-colors hover:bg-ink/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white sm:left-4 sm:top-4"
            >
              <Volume2 className="h-4 w-4" aria-hidden /> Tap for sound
            </button>
          )}
        </div>
      </div>
      <figcaption className="relative mt-4 font-sans text-[14px] text-muted">
        Watch the 4-minute demo: real transactions on QDay Aevum testnet
      </figcaption>
    </figure>
  );
}
