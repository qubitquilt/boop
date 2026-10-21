# Rebrand screenshots

Reference captures of the violet + mint identity (styleguide revision 4),
taken against the e2e fixture data. They are here so a reviewer can see what
the rebrand looks like without booting the workspace, and so the styleguide's
claims have something to point at.

| File                    | Surface   | Theme | What it shows                                                                                         |
| ----------------------- | --------- | ----- | ----------------------------------------------------------------------------------------------------- |
| `site-dark.png`         | Marketing | Dark  | The hero, the nav lockup with the vector mark, the photographic pug on its cream matte                |
| `site-light.png`        | Marketing | Light | The same page in the Alabaster Light theme                                                            |
| `admin-home-dark.png`   | Admin     | Dark  | The platform welcome page: the KPI strip and the quick links                                          |
| `admin-home-light.png`  | Admin     | Light | The same page in the light theme                                                                      |
| `admin-runs-dark.png`   | Admin     | Dark  | The runs split view: the KPI strip, the filter card, the table, and the inspector with a run selected |
| `admin-runs-light.png`  | Admin     | Light | The same page in the light theme                                                                      |
| `admin-brand-kit.png`   | Admin     | Dark  | `/settings/brand` — the vector Boop at every scale, the palette, the type specimens                   |
| `tenant-home-dark.png`  | Tenant    | Dark  | The tenant console home: the KPI cards and the recent-runs table                                      |
| `tenant-home-light.png` | Tenant    | Light | The same page in the light theme                                                                      |
| `tenant-runs-light.png` | Tenant    | Light | The tenant runs list                                                                                  |

## How they were taken

The e2e fixture receiver, the three dev servers with the e2e secrets, and
Playwright. The theme is flipped with the app's own toggle, so the captures
show what a reader sees rather than a forced class.

The captures are not regenerated on every build — they are a design record,
not a snapshot test. The e2e suite is what guards the behaviour; these are
what a reviewer looks at.
