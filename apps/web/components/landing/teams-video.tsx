"use client";

import { useRef, useEffect, useState } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";

export function TeamsVideo() {
  const ref = useRef<HTMLVideoElement>(null);
  const [visible, setVisible] = useState(false);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)") ?? false;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (visible && !reducedMotion) {
      void ref.current?.play().catch(() => {});
    }
  }, [visible, reducedMotion]);

  return (
    <video
      ref={ref}
      loop={!reducedMotion}
      muted
      playsInline
      controls={reducedMotion}
      preload="none"
      // A still from the video, shown until it plays and kept under reduced motion.
      poster="/video/TeamsFeature-poster.jpg"
      src={visible ? "/video/TeamsFeature.mp4" : undefined}
      className="w-full aspect-video block bg-muted"
      aria-label="Demo of team collaboration features: creating a team, inviting members, and sharing endpoints"
    />
  );
}
