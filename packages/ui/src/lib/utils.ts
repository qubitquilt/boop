/**
 * The `cn` class utility.
 *
 * shadcn/ui now ships `cn` as a compiled package — a drop-in for
 * `twMerge(clsx(...))` — and the registry components import it by
 * name. Re-exporting it here keeps one implementation and one import
 * path: the registry components resolve `@/lib/utils`, the apps resolve
 * `@boop/ui`, and both land on the same function.
 *
 * `cn` merges conflicting Tailwind classes rather than letting them
 * compete, so a `className` prop beats the component's own classes
 * instead of depending on the stylesheet order.
 */

export { cn, clsx, twMerge } from "cn";
