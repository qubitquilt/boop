"use client";

import { useState } from "react";

// BOOP-399 verification: conditional hook call must fail eslint
// (react-hooks/rules-of-hooks) so the checks job fails loudly.
export default function Page() {
  if (process.env.NODE_ENV === "never") {
    const [never] = useState(0);
    console.log(never);
  }
  return (
    <div style={{ padding: "var(--boop-gutter)" }}>
      <h1>boop tenant</h1>
      <p>
        Phase 10 scaffold home — route shells only, no business logic
        (BOOP-277).
      </p>
    </div>
  );
}

// BOOP-399 verification: this line must fail eslint (no-debugger)
debugger;
