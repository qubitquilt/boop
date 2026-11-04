import type { ReactNode } from "react";

// Static page title. A deeper route lives under this segment, and a
// title declared here without a template becomes that child's
// resolution boundary, so the child would lose its "· BoopPr" suffix. The
// template is re-declared for it.
export const metadata = {
  title: { default: "Pull requests", template: "%s · BoopPr" },
};

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
