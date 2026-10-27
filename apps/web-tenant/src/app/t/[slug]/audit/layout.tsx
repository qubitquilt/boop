import type { ReactNode } from "react";

// Static page title. The page is a client component, so the title
// lives on this pass-through layout. For this segment's own page a bare
// title resolves against the root template ("%s · BoopPr"); nothing is
// nested below it, so no template is declared here.
export const metadata = { title: "Audit log" };

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
