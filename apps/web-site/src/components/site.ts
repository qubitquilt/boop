/** App-side URLs. booppr.com is the public surface; the funnel and
 * the app live on app.booppr.com (web-tenant). BOOP-367: /signup
 * carries no plan parameter — the product has no self-serve plan
 * choice, so the URL is the single funnel entry. */
export const APP_URL = "https://app.booppr.com";

export const signupUrl = `${APP_URL}/signup`;

export const loginUrl = `${APP_URL}/login`;
