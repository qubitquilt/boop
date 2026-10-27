import { AdminsPage } from "./admins-inner";


// Static page title. The page renders as "Admins" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Admins" };

// BOOP-44: the admins management page.

export default function Page() {
  return <AdminsPage />;
}
