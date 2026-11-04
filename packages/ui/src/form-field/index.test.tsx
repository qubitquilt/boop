import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { FormField } from "./index";
import { Input } from "../input";

/**
 * BOOP-478 review F3/F4: FormField's label association is only as good
 * as the control's forwarding of `id` and the aria attributes. This
 * locks the shared `Input` path — the one every settings form uses —
 * and the merge rule for a caller's own `aria-describedby`.
 */
describe("FormField", () => {
  test("the id and error wiring land on the shared Input", () => {
    const html = renderToStaticMarkup(
      <FormField id="budget-cap" label="Monthly spend limit" description="Leave blank." error="Too small">
        <Input type="number" />
      </FormField>,
    );
    expect(html).toContain('for="budget-cap"');
    expect(html).toContain('id="budget-cap"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain(
      'aria-describedby="budget-cap-error budget-cap-description"',
    );
    expect(html).toContain('id="budget-cap-error"');
    expect(html).toContain('id="budget-cap-description"');
  });

  test("a valid field carries no aria-invalid", () => {
    const html = renderToStaticMarkup(
      <FormField id="budget-alert" label="Alert threshold">
        <Input type="number" />
      </FormField>,
    );
    expect(html).not.toContain('aria-invalid="');
    expect(html).toContain('id="budget-alert"');
  });

  test("a caller's aria-describedby is kept, after the derived ids", () => {
    const html = renderToStaticMarkup(
      <FormField id="lens-name" label="Lens name" error="Required">
        <Input aria-describedby="hint-from-caller" />
      </FormField>,
    );
    expect(html).toContain(
      'aria-describedby="lens-name-error hint-from-caller"',
    );
  });
});
