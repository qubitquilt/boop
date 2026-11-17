"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  Alert,
  AlertDescription,
  Button,
  Input,
  PageContainer,
  Surface,
  SurfaceHeaderTitle,
  ThemeList,
  type ThemeSummary,
} from "@boop/ui";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { tenantApi } from "@/lib/client-api";

/**
 * BOOP-553: the Knowledge page's Themes view.
 *
 * A theme is a product area. The foreman proposes one and the tenant
 * confirms it (or renames it and confirms); the tenant may also write
 * one outright.
 *
 * The proposals are the band at the top of the view. Confirming one
 * moves it into the confirmed list, and the work already grouped
 * under a renamed theme keeps the name it was grouped under.
 */
export default function KnowledgePage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);

  const [themes, setThemes] = useState<ThemeSummary[]>([]);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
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
      setLoadError(
        "We could not load the themes. Reload before making changes.",
      );
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const confirm = useCallback(
    async (themeId: string) => {
      setBusy(true);
      try {
        await tenantApi().confirmTenantTheme(slug, themeId);
        setStatus({ kind: "ok", text: "Theme confirmed." });
        await reload();
      } catch {
        setStatus({ kind: "err", text: "We could not confirm the theme." });
      } finally {
        setBusy(false);
      }
    },
    [slug, reload],
  );

  const renameAndConfirm = useCallback(
    async (themeId: string, newTitle: string) => {
      setBusy(true);
      try {
        await tenantApi().confirmTenantTheme(slug, themeId, { title: newTitle });
        setStatus({ kind: "ok", text: "Theme renamed and confirmed." });
        await reload();
      } catch {
        setStatus({
          kind: "err",
          text: "We could not rename and confirm the theme.",
        });
      } finally {
        setBusy(false);
      }
    },
    [slug, reload],
  );

  const archive = useCallback(
    async (themeId: string) => {
      setBusy(true);
      try {
        await tenantApi().archiveTenantTheme(slug, themeId);
        setStatus({ kind: "ok", text: "Theme archived." });
        await reload();
      } catch {
        setStatus({ kind: "err", text: "We could not archive the theme." });
      } finally {
        setBusy(false);
      }
    },
    [slug, reload],
  );

  const create = useCallback(async () => {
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
      await reload();
    } catch {
      setStatus({ kind: "err", text: "We could not create the theme." });
    } finally {
      setBusy(false);
    }
  }, [slug, title, description, reload]);

  return (
    <PageContainer>
      <Surface>
        <SurfaceHeaderTitle title="Knowledge" />
        <p className="m-0 text-sm text-muted-foreground">
          Themes are the product areas your work is grouped into. A theme the
          foreman proposes waits for your confirmation; a theme you write is
          confirmed straight away.
        </p>
      </Surface>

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

      <ThemeList
        themes={themes}
        onConfirm={(themeId) => void confirm(themeId)}
        onRenameAndConfirm={(themeId, newTitle) =>
          void renameAndConfirm(themeId, newTitle)
        }
        onArchive={(themeId) => void archive(themeId)}
      />

      <Surface>
        <SurfaceHeaderTitle title="New theme" />
        <div className="flex flex-col gap-3">
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Theme name"
            aria-label="Theme name"
          />
          <Input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="One line about the product area"
            aria-label="Theme description"
          />
          <div>
            <Button
              variant="primary"
              onClick={() => void create()}
              disabled={busy}
              aria-label="Create theme"
            >
              Create theme
            </Button>
          </div>
        </div>
      </Surface>
    </PageContainer>
  );
}
