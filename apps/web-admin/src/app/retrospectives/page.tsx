import { RetrospectivesPage } from "./retrospectives-inner";


// Static page title. The page renders as "Retrospectives" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Retrospectives" };

// BOOP-103: the retrospective console page. A thin server wrapper; the
// data fetching and tabs live in retrospectives-inner.tsx, mirroring
// settings/feature-flags.

export default function Page() {
  return <RetrospectivesPage />;
}