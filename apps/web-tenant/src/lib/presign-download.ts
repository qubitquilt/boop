// BOOP-415: presigned-download helpers.
//
// The receiver's GET presign carries a 5-minute TTL
// (RustFSGetTTLSeconds, artifacts.go). A URL minted away from the
// moment of interaction is dead by the time a human uses it — the
// 2026-10-12 dogfood hit exactly that with a summary link minted
// minutes earlier. So the download paths mint at click and hand the
// BYTES to the browser as a Blob object URL: the presigned URL never
// reaches the address bar (where it outlives its validity and reads
// like a reusable link), and nothing can expire between mint and
// click.
//
// Pure browser plumbing, extracted from the artifacts tab so the
// "Download all" flow and the single-row flow share it (and so a
// test can pin the sequencing without a component render).

export type DownloadOutcome =
  | { ok: true; filename: string }
  | { ok: false; filename: string; reason: string };

/**
 * downloadViaBlob: presign (the caller's own API call), fetch the
 * presigned URL, and hand the bytes to the browser as a download.
 * `presign` returns the URL; everything else is this helper's job.
 * objectURLs are revoked in a finally so a long "Download all" run
 * does not leak blobs.
 */
export async function downloadViaBlob(
  filename: string,
  presign: () => Promise<{ url: string }>,
): Promise<DownloadOutcome> {
  try {
    const dl = await presign();
    const res = await fetch(dl.url, { cache: "no-store" });
    if (!res.ok) {
      return { ok: false, filename, reason: `download failed (${res.status})` };
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
    return { ok: true, filename };
  } catch (err) {
    return {
      ok: false,
      filename,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * A single artifact to download: the filename to save under and the
 * caller's own presign call, minted when its turn comes.
 */
export type DownloadRequest = {
  filename: string;
  presign: () => Promise<{ url: string }>;
};

/**
 * downloadMany: run downloadViaBlob over each request in order,
 * awaiting each download before minting the next presign. The
 * sequencing is the point — "Download selected / all" issues one
 * presign per artifact at the moment of its own download, so the
 * browser sees a single gesture and no popup-blocker race can eat
 * the later files.
 */
export async function downloadMany(
  requests: DownloadRequest[],
): Promise<DownloadOutcome[]> {
  const outcomes: DownloadOutcome[] = [];
  for (const { filename, presign } of requests) {
    outcomes.push(await downloadViaBlob(filename, presign));
  }
  return outcomes;
}

/**
 * Render the failure line for a batch of outcomes: every failure
 * names its artifact; successes are counted, not listed.
 */
export function summarizeOutcomes(
  label: string,
  outcomes: DownloadOutcome[],
): string | null {
  const failed = outcomes.filter((o) => !o.ok);
  if (failed.length === 0) return null;
  const names = failed
    .map((f) => f.filename)
    .slice(0, 3)
    .join(", ");
  const more = failed.length > 3 ? ` +${failed.length - 3} more` : "";
  return `${label}: ${failed.length} download${failed.length === 1 ? "" : "s"} failed — ${names}${more}`;
}
