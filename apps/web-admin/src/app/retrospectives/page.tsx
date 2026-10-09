import { RetrospectivesPage } from "./retrospectives-inner";

// BOOP-348: the retrospective console page. A thin server wrapper; the
// data fetching and tabs live in retrospectives-inner.tsx, mirroring
// settings/feature-flags.

export default function Page() {
  return <RetrospectivesPage />;
}