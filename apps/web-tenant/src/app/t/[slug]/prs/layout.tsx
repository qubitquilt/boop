import type { ReactNode } from "react";

// Static page title. This segment has a deeper route (prs/[owner]/…),
// so the template is re-declared here: a bare title would replace the
// root's for everything nested under it.
export const metadata = {
  title: { default: "Pull requests", template: "%s · BoopPr" },
};

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
