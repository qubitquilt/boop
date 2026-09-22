import type { Meta, StoryObj } from "@storybook/react";
import { z } from "zod";
import { ConfigForm, type ServerFieldError } from "./index";

const schema = z.object({
  persona: z.string().min(1, "persona must not be empty"),
  budget: z.number().min(1, "budget must be at least $1"),
  allowed_repos: z.string().min(1, "at least one repo"),
});

const initial = {
  persona: "Staff engineer, terse reviews.",
  budget: 300,
  allowed_repos: "owner/repo-a",
};

const meta: Meta<typeof ConfigForm> = {
  component: ConfigForm,
};
export default meta;
type StoryFactory = StoryObj<typeof ConfigForm>;

export const Default: StoryFactory = {
  args: {
    schema: undefined as never,
  },
  render: () => (
    <ConfigForm
      schema={schema}
      value={initial}
      onSave={async () => {}}
      preview={
        <pre style={{ fontSize: 12 }}>{JSON.stringify(initial, null, 2)}</pre>
      }
    />
  ),
};

export const ValidationError: StoryFactory = {
  render: () => (
    <ConfigForm
      schema={schema}
      value={{ persona: "", budget: 0, allowed_repos: "" }}
      onSave={async () => {}}
    />
  ),
};

// zod issues merge with the server-shaped error (BoopApiError.param style).
export const ServerError: StoryFactory = {
  render: () => {
    const serverError: ServerFieldError = {
      field: "budget",
      message: "budget exceeds the plan cap",
    };
    return (
      <ConfigForm
        schema={schema}
        value={initial}
        onSave={async () => {}}
        serverError={serverError}
      />
    );
  },
};

export const Disabled: StoryFactory = {
  render: () => (
    <ConfigForm
      schema={schema}
      value={initial}
      onSave={async () => {}}
      disabled
    />
  ),
};

export const ReasonRequired: StoryFactory = {
  render: () => (
    <ConfigForm
      schema={schema}
      value={initial}
      onSave={async () => {}}
      reasonRequired
      disabled
    />
  ),
};
