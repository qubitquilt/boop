"use client";

import { useState } from "react";
import {
  Badge,
  Button,
  CRITERION_THRESHOLD_BOUNDS,
  FormField,
  Input,
  formatCriterionThresholdRange,
} from "@boop/ui";
import type { CriterionDimension } from "@boop/api-client/tenant";
import {
  CRITERION_REMOVE_CONFIRM_COPY,
  availableDimensionsForDrafts,
  criterionDimensionDefaultDraft,
  criterionDimensionLabel,
  criterionThresholdHelpText,
  type CriterionDraft,
  type CriterionFieldErrors,
} from "@/lib/goals";

/**
 * Shared acceptance-criteria authoring editor used by the New goal form and
 * the Goal detail Progress tab (BOOP-551, #1061).
 *
 * Keeps dimensions platform-fixed while letting tenants edit questions and
 * thresholds, remove criteria (with explicit confirmation naming what happens
 * to already-recorded results), or add any remaining unused platform dimension.
 */
export function CriteriaEditor({
  idPrefix,
  drafts,
  onChange,
  fieldErrors,
  disabled,
}: {
  idPrefix: string;
  drafts: CriterionDraft[];
  onChange: (next: CriterionDraft[]) => void;
  fieldErrors: Record<string, CriterionFieldErrors>;
  disabled?: boolean;
}) {
  const [confirmRemoveDim, setConfirmRemoveDim] =
    useState<CriterionDimension | null>(null);
  const [selectedAddDim, setSelectedAddDim] = useState<string>("");

  const remaining = availableDimensionsForDrafts(drafts);
  const effectiveAddDim =
    remaining.find((s) => s.dimension === selectedAddDim)?.dimension ??
    remaining[0]?.dimension ??
    "";

  function updateCriterion(
    dimension: CriterionDimension,
    patch: Partial<CriterionDraft>,
  ) {
    onChange(
      drafts.map((item) =>
        item.dimension === dimension ? { ...item, ...patch } : item,
      ),
    );
  }

  function confirmRemove(dimension: CriterionDimension) {
    onChange(drafts.filter((item) => item.dimension !== dimension));
    setConfirmRemoveDim(null);
  }

  function handleAddDimension() {
    if (!effectiveAddDim) return;
    onChange([...drafts, criterionDimensionDefaultDraft(effectiveAddDim)]);
    setSelectedAddDim("");
  }

  const range = formatCriterionThresholdRange();

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {drafts.length === 0 ? (
        <div
          data-testid={`${idPrefix}-empty-criteria`}
          className="rounded-md border border-border bg-muted p-3 text-sm text-muted-foreground"
        >
          <p className="m-0 font-medium text-foreground">0 of 0 criteria</p>
          <p className="mt-1 mb-0 text-xs text-muted-foreground">
            A goal with no criteria is allowed. Add a platform dimension below
            whenever you want reviews measured against a question.
          </p>
        </div>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {drafts.map((criterion) => {
            const label = criterionDimensionLabel(criterion.dimension);
            const errs = fieldErrors[criterion.dimension];
            const isConfirming = confirmRemoveDim === criterion.dimension;

            return (
              <li
                key={criterion.dimension}
                data-testid={`${idPrefix}-criterion-${criterion.dimension}`}
                className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-card p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {label}
                    </span>
                    <Badge variant="outline" className="font-mono text-xs">
                      {criterion.dimension}
                    </Badge>
                  </div>
                  {!isConfirming ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      onClick={() => setConfirmRemoveDim(criterion.dimension)}
                      aria-label={`Remove ${label}`}
                    >
                      Remove
                    </Button>
                  ) : null}
                </div>

                {isConfirming ? (
                  <div
                    role="alertdialog"
                    aria-label={`Confirm removing ${label}`}
                    data-testid={`${idPrefix}-remove-confirm-${criterion.dimension}`}
                    className="flex flex-col gap-2 rounded-sm border border-destructive/40 bg-muted p-3 text-xs"
                  >
                    <p className="m-0 font-medium text-foreground">
                      Remove {label}?
                    </p>
                    <p className="m-0 text-muted-foreground">
                      {CRITERION_REMOVE_CONFIRM_COPY}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        disabled={disabled}
                        onClick={() => confirmRemove(criterion.dimension)}
                        aria-label={`Confirm remove ${label}`}
                      >
                        Confirm remove
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={disabled}
                        onClick={() => setConfirmRemoveDim(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : null}

                <FormField
                  id={`${idPrefix}-${criterion.dimension}-question`}
                  label="Question"
                  error={errs?.question}
                >
                  <Input
                    value={criterion.question}
                    onChange={(e) =>
                      updateCriterion(criterion.dimension, {
                        question: e.target.value,
                      })
                    }
                    disabled={disabled}
                    required
                  />
                </FormField>

                <FormField
                  id={`${idPrefix}-${criterion.dimension}-threshold`}
                  label={`Threshold (${range})`}
                  description={criterionThresholdHelpText()}
                  error={errs?.threshold}
                >
                  <Input
                    type="number"
                    inputMode="decimal"
                    step="0.05"
                    min={CRITERION_THRESHOLD_BOUNDS.floor}
                    max={CRITERION_THRESHOLD_BOUNDS.ceiling}
                    value={criterion.thresholdText}
                    onChange={(e) =>
                      updateCriterion(criterion.dimension, {
                        thresholdText: e.target.value,
                      })
                    }
                    disabled={disabled}
                    required
                  />
                </FormField>
              </li>
            );
          })}
        </ul>
      )}

      {remaining.length > 0 ? (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-[200px]">
            <FormField
              id={`${idPrefix}-add-dimension`}
              label="Add a criterion"
              description="Choose one of the remaining platform dimensions."
            >
              <select
                value={effectiveAddDim}
                onChange={(e) => setSelectedAddDim(e.target.value)}
                disabled={disabled}
                className="flex h-9 w-full rounded-sm border border-input bg-muted px-2.5 text-sm text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                {remaining.map((spec) => (
                  <option key={spec.dimension} value={spec.dimension}>
                    {spec.label} ({spec.dimension})
                  </option>
                ))}
              </select>
            </FormField>
          </div>
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || !effectiveAddDim}
            onClick={handleAddDimension}
          >
            Add criterion
          </Button>
        </div>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">
          All platform criterion dimensions are included on this goal.
        </p>
      )}
    </div>
  );
}
