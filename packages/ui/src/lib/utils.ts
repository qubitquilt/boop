/**
 * The `cn` class utility — clsx plus tailwind-merge.
 *
 * clsx flattens the conditional class arguments. tailwind-merge
 * resolves conflicts so a `className` prop beats the component's own
 * classes: `cn("bg-primary", "bg-red-500")` is `bg-red-500`, not two
 * competing background utilities where the winner depends on the
 * stylesheet order.
 */

import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
