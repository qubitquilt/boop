import type { ReactNode } from "react";

// Static page title. Re-declare the template so deeper ticket routes keep
// the "· BoopPr" suffix instead of terminating metadata resolution here.
export const metadata = {
  title: { default: "Tickets", template: "%s · BoopPr" },
};

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
