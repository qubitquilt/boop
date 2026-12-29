"use client";

import { useCallback, useEffect, useState, use, type FormEvent } from "react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  EmptyState,
  FormField,
  GuideCallout,
  Input,
  PageContainer,
  PageHeader,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TextArea,
  ThemeList,
  type ThemeSummary,
} from "@boop/ui";
import type {
  Goal,
  Initiative,
  MinedRule,
  RepoLearning,
  RiskArea,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { tenantActionError } from "@/lib/action-error";
import { tenantApi } from "@/lib/client-api";
import { LocalTime } from "@/app/_components/local-time";
import { InitiativesView } from "./_initiatives-view";

type KnowledgeTab =
  | "themes"
  | "initiatives"
  | "learnings"
  | "rules"
  | "risk-areas";

const VALID_TABS: KnowledgeTab[] = [
  "themes",
  "initiatives",
  "learnings",
  "rules",
  "risk-areas",
];

function initialTabFromURL(): KnowledgeTab {
  if (typeof window === "undefined") return "themes";
  const param = new URLSearchParams(window.location.search).get("tab");
  return VALID_TABS.includes(param as KnowledgeTab) ? (param as KnowledgeTab) : "themes";
}

function syncTabToURL(tab: KnowledgeTab) {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    window.history.replaceState({}, "", url.toString());
  } catch {
    // Ignore history API errors in non-browser test runners.
  }
}

export default function KnowledgePage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);

  const [activeTab, setActiveTab] = useState<KnowledgeTab>("themes");

  // Themes state
  const [themes, setThemes] = useState<ThemeSummary[]>([]);
  const [themesLoaded, setThemesLoaded] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Learnings state (lazy-loaded on tab open)
  const [learnings, setLearnings] = useState<RepoLearning[]>([]);
  const [learningsState, setLearningsState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [learningsError, setLearningsError] = useState<string | null>(null);
  const [selectedRepoKey, setSelectedRepoKey] = useState<string | null>(null);
  const [learningDraft, setLearningDraft] = useState("");
  const [learningSaving, setLearningSaving] = useState(false);
  const [learningNotice, setLearningNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Mined rules state (lazy-loaded on tab open)
  const [approvedRules, setApprovedRules] = useState<MinedRule[]>([]);
  const [candidateRules, setCandidateRules] = useState<MinedRule[]>([]);
  const [rulesState, setRulesState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [rulesNotice, setRulesNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Risk areas state (lazy-loaded on tab open)
  const [riskAreas, setRiskAreas] = useState<RiskArea[]>([]);
  const [riskState, setRiskState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [riskError, setRiskError] = useState<string | null>(null);

  // Initiatives state (lazy-loaded on tab open)
  const [initiatives, setInitiatives] = useState<Initiative[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [initiativesState, setInitiativesState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [initiativesError, setInitiativesError] = useState<string | null>(null);

  useEffect(() => {
    setActiveTab(initialTabFromURL());
  }, []);

  const reloadThemes = useCallback(async () => {
    try {
      const body = await tenantApi().listTenantThemes(slug);
      setThemes(
        body.themes.map((theme) => ({
          id: theme.id,
          title: theme.title,
          description: theme.description ?? undefined,
          state: theme.state,
          entry_count: theme.entry_count,
          updated_at: theme.updated_at,
        })),
      );
      setLoadError(null);
    } catch {
      setLoadError("We could not load the themes. Reload before making changes.");
    } finally {
      setThemesLoaded(true);
    }
  }, [slug]);

  const loadLearnings = useCallback(async () => {
    setLearningsState("loading");
    setLearningsError(null);
    try {
      const res = await tenantApi().listTenantLearnings(slug);
      const list = res.learnings ?? [];
      setLearnings(list);
      setLearningsState("ready");
      if (list.length > 0 && !selectedRepoKey) {
        const first = list[0]!;
        setSelectedRepoKey(`${first.owner}/${first.repo}`);
        setLearningDraft(first.body);
      }
    } catch (err) {
      setLearningsError(tenantActionError(err, "load repository learnings"));
      setLearningsState("error");
    }
  }, [slug, selectedRepoKey]);

  const loadRules = useCallback(async () => {
    setRulesState("loading");
    setRulesError(null);
    try {
      const res = await tenantApi().listTenantMinedRules(slug);
      setApprovedRules(res.approved ?? []);
      setCandidateRules(res.candidates ?? []);
      setRulesState("ready");
    } catch (err) {
      setRulesError(tenantActionError(err, "load learned rules"));
      setRulesState("error");
    }
  }, [slug]);

  const loadRiskAreas = useCallback(async () => {
    setRiskState("loading");
    setRiskError(null);
    try {
      const res = await tenantApi().listTenantRiskAreas(slug);
      setRiskAreas(res.risk_areas ?? []);
      setRiskState("ready");
    } catch (err) {
      setRiskError(tenantActionError(err, "load risk areas"));
      setRiskState("error");
    }
  }, [slug]);

  const loadInitiatives = useCallback(async () => {
    setInitiativesState("loading");
    setInitiativesError(null);
    try {
      const [initRes, goalRes] = await Promise.all([
        tenantApi().listTenantInitiatives(slug),
        tenantApi().listTenantGoals(slug),
      ]);
      setInitiatives(initRes.initiatives ?? []);
      setGoals(goalRes.goals ?? []);
      setInitiativesState("ready");
    } catch (err) {
      setInitiativesError(tenantActionError(err, "load initiatives"));
      setInitiativesState("error");
    }
  }, [slug]);

  useEffect(() => {
    void reloadThemes();
  }, [reloadThemes]);

  useEffect(() => {
    if (activeTab === "learnings" && learningsState === "idle") void loadLearnings();
    if (activeTab === "rules" && rulesState === "idle") void loadRules();
    if (activeTab === "risk-areas" && riskState === "idle") void loadRiskAreas();
    if (activeTab === "initiatives" && initiativesState === "idle") void loadInitiatives();
  }, [activeTab, learningsState, rulesState, riskState, initiativesState, loadLearnings, loadRules, loadRiskAreas, loadInitiatives]);

  function handleTabChange(next: string) {
    const tab = VALID_TABS.includes(next as KnowledgeTab) ? (next as KnowledgeTab) : "themes";
    setActiveTab(tab);
    syncTabToURL(tab);
  }

  const confirm = useCallback(
    async (themeId: string) => {
      setBusy(true);
      try {
        await tenantApi().confirmTenantTheme(slug, themeId);
        setStatus({ kind: "ok", text: "Theme confirmed." });
        await reloadThemes();
      } catch {
        setStatus({ kind: "err", text: "We could not confirm the theme." });
      } finally {
        setBusy(false);
      }
    },
    [slug, reloadThemes],
  );

  const renameAndConfirm = useCallback(
    async (themeId: string, newTitle: string) => {
      setBusy(true);
      try {
        await tenantApi().confirmTenantTheme(slug, themeId, { title: newTitle });
        setStatus({ kind: "ok", text: "Theme renamed and confirmed." });
        await reloadThemes();
      } catch {
        setStatus({ kind: "err", text: "We could not rename and confirm the theme." });
      } finally {
        setBusy(false);
      }
    },
    [slug, reloadThemes],
  );

  const archive = useCallback(
    async (themeId: string) => {
      setBusy(true);
      try {
        await tenantApi().archiveTenantTheme(slug, themeId);
        setStatus({ kind: "ok", text: "Theme archived." });
        await reloadThemes();
      } catch {
        setStatus({ kind: "err", text: "We could not archive the theme." });
      } finally {
        setBusy(false);
      }
    },
    [slug, reloadThemes],
  );

  const create = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      const name = title.trim();
      if (!name) {
        setStatus({ kind: "err", text: "A theme needs a name." });
        return;
      }
      setBusy(true);
      try {
        await tenantApi().createTenantTheme(slug, {
          title: name,
          description: description.trim() || undefined,
        });
        setTitle("");
        setDescription("");
        setStatus({ kind: "ok", text: "Theme created." });
        await reloadThemes();
      } catch {
        setStatus({ kind: "err", text: "We could not create the theme." });
      } finally {
        setBusy(false);
      }
    },
    [slug, title, description, reloadThemes],
  );

  const selectedLearning = learnings.find((l) => `${l.owner}/${l.repo}` === selectedRepoKey) ?? null;

  async function saveLearning() {
    if (!selectedLearning) return;
    setLearningSaving(true);
    setLearningNotice(null);
    try {
      const updated = await tenantApi().putTenantLearning(
        slug,
        selectedLearning.owner,
        selectedLearning.repo,
        { body: learningDraft, expected_revision: selectedLearning.revision },
      );
      setLearnings((prev) =>
        prev.map((l) => (l.owner === updated.owner && l.repo === updated.repo ? updated : l)),
      );
      setLearningDraft(updated.body);
      setLearningNotice({ kind: "ok", text: `Saved revision ${updated.revision}.` });
    } catch (err) {
      setLearningNotice({ kind: "err", text: tenantActionError(err, "save learnings") });
    } finally {
      setLearningSaving(false);
    }
  }

  async function approveRule(ruleId: number) {
    setRulesNotice(null);
    try {
      await tenantApi().approveTenantMinedRule(slug, ruleId);
      setRulesNotice({ kind: "ok", text: "Rule approved. Future reviews will apply it." });
      await loadRules();
    } catch (err) {
      setRulesNotice({ kind: "err", text: tenantActionError(err, "approve rule") });
    }
  }

  async function dismissRule(ruleId: number) {
    setRulesNotice(null);
    try {
      await tenantApi().deleteTenantMinedRule(slug, ruleId);
      setRulesNotice({ kind: "ok", text: "Rule dismissed." });
      await loadRules();
    } catch (err) {
      setRulesNotice({ kind: "err", text: tenantActionError(err, "dismiss rule") });
    }
  }

  return (
    <PageContainer gap="gap-4">
      <PageHeader
        title="Knowledge"
        subtitle="Product themes, repository learnings, mined review rules, and known risk hotspots."
      />

      <GuideCallout
        id="knowledge-hub"
        title="How Knowledge works in Boop"
        badge={{ label: "Active + Factory", tone: "active" }}
        description="Themes group plans and what Boop learned under them. Initiatives show your goal hierarchy and progress. Repo Learnings, Learned Rules, and Risk Areas capture what PR reviews learn over time."
        steps={[
          {
            label: "Confirm Product Themes",
            detail: "Approve proposed areas or create your own before planning.",
          },
          {
            label: "Curate Repo Learnings",
            detail: "Evergreen markdown notes maintained by reviews per repo.",
          },
          {
            label: "Approve Learned Rules",
            detail: "Promote candidate rules mined from applied fixes.",
          },
        ]}
      />

      <Tabs
        tabs={[
          { key: "themes", label: "Themes", badge: themes.length },
          { key: "initiatives", label: "Initiatives", badge: initiativesState === "ready" ? initiatives.length : undefined },
          { key: "learnings", label: "Repo learnings", badge: learningsState === "ready" ? learnings.length : undefined },
          { key: "rules", label: "Learned rules", badge: rulesState === "ready" ? approvedRules.length + candidateRules.length : undefined },
          { key: "risk-areas", label: "Risk areas", badge: riskState === "ready" ? riskAreas.length : undefined },
        ]}
        activeKey={activeTab}
        onChange={handleTabChange}
      />

      {activeTab === "themes" ? (
        <div id="boop-tabpanel-themes" role="tabpanel" aria-labelledby="boop-tab-themes" className="flex flex-col gap-4">
          {loadError ? (
            <Alert variant="destructive">
              <AlertDescription>{loadError}</AlertDescription>
            </Alert>
          ) : null}

          {status ? (
            <Alert variant={status.kind === "err" ? "destructive" : "default"}>
              <AlertDescription>{status.text}</AlertDescription>
            </Alert>
          ) : null}

          {!themesLoaded ? (
            <Skeleton className="h-32 w-full" />
          ) : (
            <ThemeList
              themes={themes}
              onConfirm={(themeId) => void confirm(themeId)}
              onRenameAndConfirm={(themeId, newTitle) => void renameAndConfirm(themeId, newTitle)}
              onArchive={(themeId) => void archive(themeId)}
              themeHref={(themeId) =>
                `/t/${encodeURIComponent(slug)}/knowledge/${encodeURIComponent(themeId)}`
              }
            />
          )}

          <Surface
            header={
              <SurfaceHeaderTitle
                title="New theme"
                subtitle="Themes you add here are confirmed immediately and available for plans."
              />
            }
          >
            <form className="flex flex-col gap-3" onSubmit={(e) => void create(e)}>
              <FormField id="new-theme-title" label="Theme name">
                <Input
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Authentication"
                  aria-label="Theme name"
                />
              </FormField>
              <FormField id="new-theme-description" label="Description (optional)">
                <Input
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="One line about the product area"
                  aria-label="Theme description"
                />
              </FormField>
              <div>
                <Button
                  type="button"
                  variant="primary"
                  disabled={busy}
                  aria-label="Create theme"
                  onClick={() => void create()}
                >
                  Create theme
                </Button>
              </div>
            </form>
          </Surface>
        </div>
      ) : null}

      {activeTab === "initiatives" ? (
        <div
          id="boop-tabpanel-initiatives"
          role="tabpanel"
          aria-labelledby="boop-tab-initiatives"
          className="flex flex-col gap-4"
        >
          {initiativesState === "loading" ? (
            <Skeleton className="h-32 w-full" />
          ) : (
            <InitiativesView
              slug={slug}
              initiatives={initiatives}
              goals={goals}
              loadError={initiativesState === "error" ? initiativesError : null}
            />
          )}
        </div>
      ) : null}

      {activeTab === "learnings" ? (
        <div id="boop-tabpanel-learnings" role="tabpanel" aria-labelledby="boop-tab-learnings" className="flex flex-col gap-4">
          {learningsError ? (
            <Alert variant="destructive">
              <AlertDescription>{learningsError}</AlertDescription>
            </Alert>
          ) : null}
          {learningNotice ? (
            <Alert variant={learningNotice.kind === "err" ? "destructive" : "default"}>
              <AlertDescription>{learningNotice.text}</AlertDescription>
            </Alert>
          ) : null}
          {learningsState === "loading" ? (
            <Skeleton className="h-48 w-full" />
          ) : learnings.length === 0 ? (
            <Surface>
              <EmptyState
                title="No repository learnings yet"
                description="When the learnings flag is enabled for a repo, PR reviews maintain an evergreen markdown document here automatically."
              />
            </Surface>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
              <Surface header={<SurfaceHeaderTitle title="Repositories" />}>
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {learnings.map((l) => {
                    const key = `${l.owner}/${l.repo}`;
                    const active = key === selectedRepoKey;
                    return (
                      <li key={key}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRepoKey(key);
                            setLearningDraft(l.body);
                            setLearningNotice(null);
                          }}
                          className={`w-full rounded-sm px-2.5 py-2 text-left text-sm transition-colors ${
                            active
                              ? "bg-accent font-medium text-accent-foreground"
                              : "text-foreground hover:bg-muted"
                          }`}
                        >
                          <span className="block truncate font-mono text-xs">{key}</span>
                          <span className="text-xs text-muted-foreground">rev {l.revision}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </Surface>

              {selectedLearning ? (
                <Surface
                  header={
                    <SurfaceHeaderTitle
                      title={`${selectedLearning.owner}/${selectedLearning.repo}`}
                      subtitle={`Revision ${selectedLearning.revision} · updated ${selectedLearning.updated_at.slice(0, 10)}`}
                    />
                  }
                  actions={
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={learningSaving}
                      onClick={() => void saveLearning()}
                    >
                      {learningSaving ? "Saving…" : "Save changes"}
                    </Button>
                  }
                >
                  <TextArea
                    value={learningDraft}
                    onChange={(e) => setLearningDraft(e.target.value)}
                    rows={16}
                    aria-label="Repository learnings markdown"
                    className="min-h-80 font-mono text-xs"
                  />
                </Surface>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {activeTab === "rules" ? (
        <div id="boop-tabpanel-rules" role="tabpanel" aria-labelledby="boop-tab-rules" className="flex flex-col gap-4">
          {rulesError ? (
            <Alert variant="destructive">
              <AlertDescription>{rulesError}</AlertDescription>
            </Alert>
          ) : null}
          {rulesNotice ? (
            <Alert variant={rulesNotice.kind === "err" ? "destructive" : "default"}>
              <AlertDescription>{rulesNotice.text}</AlertDescription>
            </Alert>
          ) : null}
          {rulesState === "loading" ? (
            <Skeleton className="h-48 w-full" />
          ) : (
            <>
              <Surface
                header={
                  <SurfaceHeaderTitle
                    title="Pending review"
                    subtitle={`${candidateRules.length} candidate rule(s) mined from applied fixes`}
                  />
                }
              >
                {candidateRules.length === 0 ? (
                  <p className="m-0 text-sm text-muted-foreground">
                    No candidate rules awaiting approval right now.
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                    {candidateRules.map((rule) => (
                      <li key={rule.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                        <p className="m-0 whitespace-pre-wrap text-sm text-foreground">
                          {rule.rule_body}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>
                            Confidence {Math.round(rule.confidence * 100)}%
                            {rule.source_prs.length > 0
                              ? ` · PRs #${rule.source_prs.join(", #")}`
                              : ""}
                          </span>
                          <div className="flex gap-2">
                            <Button size="sm" variant="primary" onClick={() => void approveRule(rule.id)}>
                              Approve
                            </Button>
                            <Button size="sm" variant="danger" onClick={() => void dismissRule(rule.id)}>
                              Dismiss
                            </Button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Surface>

              <Surface
                header={
                  <SurfaceHeaderTitle
                    title="Approved rules"
                    subtitle={`${approvedRules.length} rule(s) active across future reviews`}
                  />
                }
              >
                {approvedRules.length === 0 ? (
                  <EmptyState
                    title="No approved learned rules yet"
                    description="When candidate rules are mined from accepted fixes, approve them above to apply them across your workspace."
                  />
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                    {approvedRules.map((rule) => (
                      <li key={rule.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                        <p className="m-0 whitespace-pre-wrap text-sm text-foreground">
                          {rule.rule_body}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>
                            Approved by {rule.approved_by || "admin"} ·{" "}
                            {rule.approved_at ? <LocalTime iso={rule.approved_at} /> : null}
                          </span>
                          <Button size="sm" variant="danger" onClick={() => void dismissRule(rule.id)}>
                            Remove
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Surface>
            </>
          )}
        </div>
      ) : null}

      {activeTab === "risk-areas" ? (
        <div id="boop-tabpanel-risk-areas" role="tabpanel" aria-labelledby="boop-tab-risk-areas" className="flex flex-col gap-4">
          {riskError ? (
            <Alert variant="destructive">
              <AlertDescription>{riskError}</AlertDescription>
            </Alert>
          ) : null}
          {riskState === "loading" ? (
            <Skeleton className="h-48 w-full" />
          ) : riskAreas.length === 0 ? (
            <Surface>
              <EmptyState
                title="No risk areas recorded yet"
                description="Confirmed bug-prone file ranges appear here when reviews record patched defects with the risk areas flag enabled."
              />
            </Surface>
          ) : (
            <Surface header={<SurfaceHeaderTitle title="Known risk areas" subtitle={`${riskAreas.length} recorded location(s)`} />}>
              <div data-boop-scroll-x="" className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Repository</TableHead>
                    <TableHead>Location</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead>Severity</TableHead>
                    <TableHead>Fixing PR</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {riskAreas.map((area, i) => (
                    <TableRow key={`${area.owner}/${area.repo}/${area.path}:${area.line_start}-${area.line_end}-${i}`}>
                      <TableCell className="font-mono text-xs">{area.owner}/{area.repo}</TableCell>
                      <TableCell className="font-mono text-xs">{area.path}:{area.line_start}–{area.line_end}</TableCell>
                      <TableCell><Badge variant="outline">{area.bug_kind}</Badge></TableCell>
                      <TableCell>{area.severity_at_fix}</TableCell>
                      <TableCell className="font-mono text-xs">{area.fixing_pr}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            </Surface>
          )}
        </div>
      ) : null}
    </PageContainer>
  );
}
