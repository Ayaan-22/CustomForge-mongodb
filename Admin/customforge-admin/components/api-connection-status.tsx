"use client";

import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";

export function ApiConnectionStatus() {
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => {
    const update = (event: Event) => {
      setReconnecting((event as CustomEvent<{ active: boolean }>).detail.active);
    };
    window.addEventListener("customforge:api-connection", update);
    return () => window.removeEventListener("customforge:api-connection", update);
  }, []);

  if (!reconnecting) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-[100] flex justify-center px-4" role="status" aria-live="polite">
      <div className="flex items-center gap-2 rounded-full border bg-background/95 px-4 py-2 text-sm shadow-lg backdrop-blur">
        <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
        Reconnecting to CustomForge…
      </div>
    </div>
  );
}
