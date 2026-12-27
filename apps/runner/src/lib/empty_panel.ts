// Why an empty expert panel recorded a failure. The cause rides on the
// synthetic failed-expert error, so the narrate placeholder can pick a
// narrative that fits it: a mechanical gate skip is not an expert
// failure, and its advice must not send the author to re-trigger the
// review or pin a different model, because neither clears the gate.
export type EmptyPanelCause = "mechanical-gate" | "empty-panel";

export class EmptyPanelError extends Error {
  override readonly cause: EmptyPanelCause;

  constructor(message: string, cause: EmptyPanelCause = "empty-panel") {
    super(message);
    this.name = "EmptyPanelError";
    this.cause = cause;
  }
}
