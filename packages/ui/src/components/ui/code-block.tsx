import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

// The shadcn/ui Code Block primitives used by traces and artifact previews.
const codeBlockVariants = cva(
  "group/code-block relative flex w-full min-w-0 flex-col overflow-hidden rounded-md text-sm has-[>[data-slot=code-block-content]:focus-visible]:ring-3 has-[>[data-slot=code-block-content]:focus-visible]:ring-ring/50 data-[size=sm]:text-xs",
  {
    variants: {
      variant: {
        default: "border border-input bg-muted text-foreground",
        destructive: "border border-destructive/30 text-destructive",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

function CodeBlock({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof codeBlockVariants> & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="code-block"
      data-variant={variant}
      data-size={size}
      className={cn(codeBlockVariants({ variant }), className)}
      {...props}
    />
  );
}

function CodeBlockContent({
  className,
  children,
  wrap = false,
  ...props
}: React.ComponentProps<"pre"> & { wrap?: boolean }) {
  return (
    <pre
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      dir="ltr"
      tabIndex={0}
      className={cn(
        "m-0 min-h-0 min-w-0 overflow-auto p-3 text-start font-mono leading-relaxed outline-none data-[wrap]:whitespace-pre-wrap data-[wrap]:break-words",
        className,
      )}
      {...props}
    >
      <code data-slot="code-block-code">{children}</code>
    </pre>
  );
}

export { CodeBlock, CodeBlockContent };
