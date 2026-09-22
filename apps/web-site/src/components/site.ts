/** App-side URLs. booppr.com is the public surface; the funnel and
 * the app live on app.booppr.com (web-tenant). */
export const APP_URL = "https://app.booppr.com";

export function signupUrl(plan?: string): string {
  return plan ? `${APP_URL}/signup?plan=${plan}` : `${APP_URL}/signup`;
}

export const loginUrl = `${APP_URL}/login`;
