import type {
  FeedbackListResponse,
  TenantFindingsResponse,
} from "@boop/api-client/tenant";
import { serverGet } from "@/lib/server-api";
import { runSlicePath } from "./_run-api";
import { FeedbackView } from "./_feedback-view";

/**
 * BOOP-38 / D5: the feedback tab. BOOP-479: the tab is a server
 * component that fetches its feedback and findings slices when
 * rendered; the form and the entry list stay a client component
 * in _feedback-view.tsx.
 */
export async function FeedbackTab({
  slug,
  runID,
}: {
  slug: string;
  runID: string;
}) {
  const [feedback, findings] = await Promise.all([
    serverGet<FeedbackListResponse>(runSlicePath(slug, runID, "feedback")),
    serverGet<TenantFindingsResponse>(runSlicePath(slug, runID, "findings")),
  ]);
  return (
    <FeedbackView
      slug={slug}
      runID={runID}
      initial={feedback}
      findings={findings.findings}
    />
  );
}
