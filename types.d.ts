// The CSS side-effect imports. The apps import their own
// `src/app/globals.css` and the shared `@boop/ui/tokens.css`; neither
// carries type information, and TypeScript needs a declaration for a
// side-effect import of an unknown module.
//
// The shared package is declared by name as well as by the wildcard,
// because the wildcard only matches relative specifiers.
declare module "*.css";
declare module "@boop/ui/tokens.css";
