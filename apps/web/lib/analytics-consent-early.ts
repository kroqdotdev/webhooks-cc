/**
 * The cookie banner before React runs. The banner is in every page's HTML,
 * hidden; a small script right after it (app/layout.tsx) shows it with the page
 * to a visitor nobody has answered for yet, and takes a click on it until
 * the component (components/providers/cookie-consent.tsx) has hydrated.
 * Waiting for hydration put it seconds after the page on a slow phone.
 *
 * Kept free of posthog-js, so the root layout can import it.
 */

/**
 * Where posthog-js keeps the choice ("1" or "0") in localStorage: a record of
 * the choice, which needs no consent itself. Each site keeps its own, since
 * localStorage is per origin; a switch between the sites carries it over
 * (applyCarriedConsent in lib/analytics-consent.ts).
 */
export const ANALYTICS_CONSENT_KEY = "whk_analytics_consent";

/** The cookie a site switch carries the choice in, `__Host-` over https. */
export const CONSENT_CARRY_COOKIE = "whk_consent_carry";

/**
 * Set when the banner is answered in this tab, so a choice made just before
 * signing in (the banner shows on the sign-in page of a new browser) can be
 * saved to the account (lib/analytics-account-consent.ts). An accept from an
 * earlier visit is not: it may have been someone else's on a shared computer,
 * and an accept saved on the account answers that person's other browsers. A
 * decline is always saved. Cleared when a signed-in session ends.
 */
export const ANSWERED_HERE_KEY = "whk_consent_answered_here";

/** Set on <html> while the banner shows from the page's HTML. */
export const CONSENT_UNANSWERED_ATTRIBUTE = "data-consent-unanswered";

/** The longest the banner waits for the page's fonts, in milliseconds. */
const FONTS_WAIT_MS = 500;

/**
 * The script, for the end of the body, so that the banner is complete when it
 * shows. It waits for the page's fonts, because the text would wrap anew when
 * they replaced the fallback, and first for the frame whose layout begins to
 * load them: measuring the page here instead would lay it out while it is
 * still being parsed, which cost every first visit main-thread time.
 *
 * It leaves the banner hidden, for the component to decide as it always did,
 * when this browser has an answer, when Do Not Track or Global Privacy Control
 * gives one, when a site switch carries one, when there is a session (the
 * account may answer), and when storage is blocked. A click stores the choice
 * as posthog-js does (a decline with its time, which posthog-js in other tabs
 * reads), and that it was made in this tab, so it holds even if the visitor
 * moves on before the page has hydrated. A decline also removes the identifier
 * posthog-js stored if another tab accepted after this page loaded. Nothing
 * else is stored, and nothing is sent.
 */
export function earlyConsentScript(sessionCookie: string): string {
  const answeredElsewhere = `(?:^|;\\s*)(?:(?:__Host-)?${CONSENT_CARRY_COOKIE}|${sessionCookie}(?:\\.\\d+)?)=`;
  return `(function(){try{
var d=document,h=d.documentElement,n=navigator,s=localStorage,shown=false,k=${JSON.stringify(ANALYTICS_CONSENT_KEY)},a=${JSON.stringify(CONSENT_UNANSWERED_ATTRIBUTE)};
if(n.doNotTrack==="1"||n.globalPrivacyControl===true||s.getItem(k)!==null||new RegExp(${JSON.stringify(answeredElsewhere)}).test(d.cookie))return;
var c=function(e){var b=e.target.closest&&e.target.closest("[data-consent-choice]");if(!b)return;
var v=b.getAttribute("data-consent-choice");try{s.setItem(k,v==="granted"?"1":"0")}catch(x){return}
h.removeAttribute(a);
try{sessionStorage.setItem(${JSON.stringify(ANSWERED_HERE_KEY)},"1");if(v==="denied"){s.setItem(k+"_out_at",Date.now());Object.keys(s).forEach(function(i){if(/^ph_.*_posthog$/.test(i))s.removeItem(i)})}}catch(x){}};
window.__whkEarlyConsentStop=function(){d.removeEventListener("click",c,true)};
var show=function(){if(!shown){shown=true;h.setAttribute(a,"")}};
d.addEventListener("click",c,true);requestAnimationFrame(function(){setTimeout(function(){d.fonts.ready.then(show)})});setTimeout(show,${FONTS_WAIT_MS})
}catch(e){}})();`.replace(/\n/g, "");
}

/**
 * Takes over from the script: the component's own buttons work from here on.
 * There is no choice to hand over. It is in storage, where posthog-js reads it,
 * and only there: another tab may have changed it since the click, and writing
 * the older one again would undo that.
 */
export function stopEarlyConsent() {
  (window as Window & { __whkEarlyConsentStop?: () => void }).__whkEarlyConsentStop?.();
}
