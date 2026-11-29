"use client";

import { useId, useRef, type MouseEvent } from "react";

const IMAGE = "/realty/how-a-match-happens.png";
const ALT =
  "How a match happens. You enter the client on the CRM. A listing assigned to you is how a match comes back to you. Four journeys: Buyer, Renter, Vendor selling, Vendor renting out. After the match, you contact the person. The system does not.";

/**
 * The "How it matches" button beside the Automatch heading: opens a native modal dialog (Esc closes it, focus stays inside, a
 * click on the backdrop closes it) showing the explainer image. The image opens full size in a new tab.
 */
export function HowItMatches() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  function open() {
    const d = dialogRef.current;
    if (d && !d.open) d.showModal();
  }

  // Esc, the Close button and a backdrop click all end in close, so focus goes back to the trigger from here.
  function onClose() {
    triggerRef.current?.focus();
  }

  // A click on the backdrop lands on the dialog itself, outside its box. Clicks on the scrollbar are inside the box.
  function onBackdropClick(e: MouseEvent<HTMLDialogElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) e.currentTarget.close();
  }

  return (
    <>
      <button ref={triggerRef} type="button" className="rt-btn" aria-haspopup="dialog" onClick={open}>
        How it matches
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        onClose={onClose}
        onClick={onBackdropClick}
        className="rt-card m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto p-0 text-[hsl(var(--foreground))] backdrop:bg-slate-900/60"
      >
        <div className="grid gap-4 p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 id={titleId} className="text-xl font-semibold">
              How a match happens
            </h2>
            <button type="button" className="rt-chip" aria-label="Close" onClick={() => dialogRef.current?.close()}>
              Close
            </button>
          </div>
          <a href={IMAGE} target="_blank" rel="noopener noreferrer" className="block">
            {/* Plain img on purpose: a static, lazy-loaded explainer; next/image would need a layout we don't need here. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={IMAGE} width={2400} height={3456} loading="lazy" alt={ALT} style={{ width: "100%", height: "auto" }} className="block rounded-lg" />
          </a>
        </div>
      </dialog>
    </>
  );
}
