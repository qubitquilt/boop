import { describe, expect, test } from "bun:test";
import { rowActivationProps } from "./row-activation";

type FakeKeyEvent = {
  key: string;
  target: unknown;
  currentTarget: unknown;
  defaultPrevented: boolean;
  preventDefault(): void;
};

function keyEvent(key: string, fromChild = false): FakeKeyEvent {
  const row = { kind: "row" };
  const child = { kind: "child" };
  const event: FakeKeyEvent = {
    key,
    target: fromChild ? child : row,
    currentTarget: row,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  return event;
}

function press(
  handler: ReturnType<typeof rowActivationProps>["onKeyDown"],
  event: FakeKeyEvent,
): void {
  // Only key/target/currentTarget/preventDefault are read by the helper.
  handler(event as never);
}

describe("rowActivationProps", () => {
  test("activates on Enter and Space when the event targets the row", () => {
    let calls = 0;
    const props = rowActivationProps(() => {
      calls += 1;
    });
    const enter = keyEvent("Enter");
    press(props.onKeyDown, enter);
    const space = keyEvent(" ");
    press(props.onKeyDown, space);
    expect(calls).toBe(2);
    expect(enter.defaultPrevented).toBe(true);
    expect(space.defaultPrevented).toBe(true);
  });

  test("ignores events that bubbled from a focusable child", () => {
    let calls = 0;
    const props = rowActivationProps(() => {
      calls += 1;
    });
    const enter = keyEvent("Enter", true);
    press(props.onKeyDown, enter);
    expect(calls).toBe(0);
    expect(enter.defaultPrevented).toBe(false);
  });

  test("link rows activate on Enter only", () => {
    let calls = 0;
    const props = rowActivationProps(() => {
      calls += 1;
    }, { space: false });
    press(props.onKeyDown, keyEvent(" "));
    expect(calls).toBe(0);
    press(props.onKeyDown, keyEvent("Enter"));
    expect(calls).toBe(1);
  });
});
