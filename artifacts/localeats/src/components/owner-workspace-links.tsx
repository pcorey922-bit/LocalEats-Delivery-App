import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

// Every shortcut targets an existing, authorization-protected management view.
const destinations = [
  [
    "Manage Orders",
    "/operations#orders",
    "Track orders, cancellations and refunds.",
  ],
  [
    "Manage Restaurants",
    "/admin?tab=restaurants",
    "Review restaurant applications and access.",
  ],
  [
    "Manage Drivers",
    "/operations#drivers",
    "Review applications and dispatch eligibility.",
  ],
  [
    "Dispatch Map",
    "/operations#dispatch",
    "See driver locations and delivery assignments.",
  ],
  [
    "Payments and Earnings",
    "/operations#payments",
    "Review the ledger, refunds and settlements.",
  ],
  [
    "System Operations",
    "/operations#system",
    "Check service health and protected diagnostics.",
  ],
  ["Notifications", "/notifications", "Read your account notifications."],
  [
    "Support",
    "/operations#support",
    "Review and respond to customer support cases.",
  ],
] as const;

export function OwnerWorkspaceLinks({ compact = false }: { compact?: boolean }) {
  return (
    <nav className={`roco-owner-links${compact ? ' roco-owner-links-compact' : ''}`} aria-label="Business management">
      {destinations.map(([label, href, description]) => (
        <a href={href} key={href}>
          <strong>
            {label}
            <span aria-hidden="true"> →</span>
          </strong>
          {!compact && <span className="roco-owner-link-description">{description}</span>}
        </a>
      ))}
    </nav>
  );
}

export function useOwnerAnchor(ready: boolean) {
  const client = useQueryClient();
  const handled = useRef(false);
  useEffect(() => {
    if (!ready || handled.current) return;
    const hash = window.location.hash;
    if (!hash) {
      handled.current = true;
      return;
    }
    const listeners = new AbortController();
    let frame = 0;
    const schedule = () => {
      if (frame || client.isFetching()) return;
      frame = requestAnimationFrame(() => {
        // The query cache settles before React commits the returned rows.
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (client.isFetching()) return;
          if (window.location.hash === hash) {
            document.getElementById(hash.slice(1))
              ?.scrollIntoView({ behavior: "instant", block: "start" });
          }
          finish();
        });
      });
    };
    const unsubscribe = client.getQueryCache().subscribe(schedule);
    function cleanup() {
      cancelAnimationFrame(frame);
      unsubscribe();
      listeners.abort();
    }
    function finish() {
      handled.current = true;
      cleanup();
    }
    // Let initial rows above the section settle, unless the owner is already
    // navigating, editing or scrolling. Polls never re-arm this alignment.
    for (const event of ["pointerdown", "keydown", "wheel", "touchstart", "hashchange"]) {
      window.addEventListener(event, finish, { capture: true, passive: true, signal: listeners.signal });
    }
    schedule();
    return cleanup;
  }, [ready, client]);
}
