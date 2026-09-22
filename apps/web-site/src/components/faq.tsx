"use client";

import { useState } from "react";

const ITEMS = [
  {
    q: "Does Boop write code?",
    a: "No. Boop reviews. You keep the pen.",
  },
  {
    q: "What does Boop do with my code?",
    a: "Each PR is cloned into a one-shot runner, reviewed, and discarded per your plan's storage policy. Code never trains a model.",
  },
  {
    q: "Which languages?",
    a: "Any language a human can review. The expert catalog covers 28 lenses, from code quality to security.",
  },
  {
    q: "Can I tune the reviews?",
    a: "Yes. Persona, per-stage models, lenses, and budgets are all per-tenant settings.",
  },
  {
    q: "How do I cancel?",
    a: "One button in billing. Your GitHub App is removed, and your data is deleted on schedule.",
  },
];

export function Faq() {
  const [open, setOpen] = useState<number | null>(null);

  return (
    <section className="block">
      <div className="wrap" style={{ maxWidth: 760 }}>
        <div className="eyebrow">05 · Questions</div>
        <h2>Asked, answered</h2>
        <div>
          {ITEMS.map((item, i) => {
            const isOpen = open === i;
            return (
              <div className="faq-item" key={item.q} {...(isOpen ? { "data-open": true } : {})}>
                <button
                  className="faq-q"
                  onClick={() => setOpen(isOpen ? null : i)}
                  aria-expanded={isOpen}
                >
                  {item.q}
                </button>
                <div className="faq-a" hidden={!isOpen}>
                  {item.a}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
