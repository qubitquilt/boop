import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  PROFILE_DISPLAY_NAMES,
  ProfileBadge,
  describeProfilePermissions,
  profileDisplayName,
} from "./index";

describe("ProfileBadge", () => {
  test("renders display names rather than raw wire tokens", () => {
    const reviewHtml = renderToStaticMarkup(<ProfileBadge profile="review" />);
    expect(reviewHtml).toContain('data-testid="profile-badge"');
    expect(reviewHtml).toContain('data-profile="review"');
    expect(reviewHtml).toContain(">Review<");

    const autofixHtml = renderToStaticMarkup(
      <ProfileBadge profile="review-autofix" />,
    );
    expect(autofixHtml).toContain('data-testid="profile-badge"');
    expect(autofixHtml).toContain('data-profile="review-autofix"');
    expect(autofixHtml).toContain(">Review with autofix<");
    expect(autofixHtml).not.toContain(">review-autofix<");
  });

  test("maps every known platform profile and title-cases unknown fallbacks", () => {
    expect(profileDisplayName("review")).toBe("Review");
    expect(profileDisplayName("review-autofix")).toBe("Review with autofix");
    expect(profileDisplayName("triage")).toBe("Triage");
    expect(profileDisplayName("planning")).toBe("Planning");
    expect(profileDisplayName("coding")).toBe("Coding");
    expect(profileDisplayName("coding-foreman")).toBe("Coding foreman");
    expect(profileDisplayName("learning")).toBe("Learning");
    expect(profileDisplayName("security-audit")).toBe("Security Audit");
    expect(profileDisplayName("custom_runner_v2")).toBe("Custom Runner V2");
    expect(profileDisplayName("")).toBe("Review");
  });

  test("freezes the shared display-name map", () => {
    expect(Object.isFrozen(PROFILE_DISPLAY_NAMES)).toBe(true);
  });

  test("falls back cleanly when profile is blank", () => {
    const html = renderToStaticMarkup(<ProfileBadge profile="  " />);
    expect(html).toContain('data-testid="profile-badge"');
    expect(html).toContain('data-profile="review"');
    expect(html).toContain(">Review<");
  });
});

describe("describeProfilePermissions", () => {
  test("describes review permissions as read-only for repository contents", () => {
    const summary = describeProfilePermissions(
      { contents: "read", issues: "write", pull_requests: "write" },
      "repo",
    );
    expect(summary.canPush).toBe(false);
    expect(summary.pushSummary).toBe("Cannot push commits to the repository.");
    expect(summary.reads).toContain("Repository files and git history");
    expect(summary.reads).toContain("Pull requests and review threads");
    expect(summary.reads).toContain("Issues and issue comments");
    expect(summary.writes).toContain("Pull request reviews and inline comments");
    expect(summary.writes).toContain("Issue comments and labels");
    expect(summary.writes).not.toContain("Commits to the pull request branch");
  });

  test("describes review-autofix permissions as able to push to the PR branch", () => {
    const summary = describeProfilePermissions(
      { contents: "write", issues: "write", pull_requests: "write" },
      "repo",
    );
    expect(summary.canPush).toBe(true);
    expect(summary.pushSummary).toBe(
      "May push commits to the pull request branch.",
    );
    expect(summary.reads).toContain("Repository files and git history");
    expect(summary.writes).toContain("Commits to the pull request branch");
  });

  test("handles full repository scope and unknown permission names", () => {
    const summary = describeProfilePermissions(
      { contents: "write", custom_checks: "read" },
      "full",
    );
    expect(summary.canPush).toBe(true);
    expect(summary.pushSummary).toBe(
      "May push commits across installed repositories.",
    );
    expect(summary.reads).toContain("Custom checks");
  });
});
