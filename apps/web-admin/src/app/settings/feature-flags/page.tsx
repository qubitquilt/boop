import { FeatureFlagsPage } from "./flags-inner";


// Static page title. The page renders as "Feature flags" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Feature flags" };

// BOOP-44: the feature-flags management page.

export default function Page() {
  return <FeatureFlagsPage />;
}
