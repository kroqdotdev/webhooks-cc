/**
 * The cookie banner before React runs. The banner is in every page's HTML,
 * hidden; a small script right after it (app/layout.tsx) shows it with the page
 * to a visitor nobody has answered for yet, and takes a click on it until
 * the component (components/providers/cookie-consent.tsx) has hydrated.
 * Waiting for hydration put it seconds after the page on a slow phone.
 *
 * Kept free of posthog-js, so the root layout can import it.
 */

/** Where posthog-js keeps the choice ("1" or "0"); see lib/analytics-consent.ts. */
export const ANALYTICS_CONSENT_KEY = "whk_analytics_consent";

/** The cookie a site switch carries the choice in, `__Host-` over https. */
export const CONSENT_CARRY_COOKIE = "whk_consent_carry";

/** Set on <html> while the banner shows from the page's HTML. */
export const CONSENT_UNANSWERED_ATTRIBUTE = "data-consent-unanswered";

export type ConsentChoice = "granted" | "denied";

interface EarlyConsent {
  /** What was clicked before the component took over. */
  choice: ConsentChoice | null;
  /** Stops listening: the component's own buttons work from here on. */
  stop: () => void;
}

/** The longest the banner waits for the page's fonts, in milliseconds. */
const FONTS_WAIT_MS = 500;

/**
 * The script, for the end of the body, so that the banner is complete when it
 * shows. It waits for the fonts the page has begun to load (measuring the page
 * begins it), because the text would wrap anew when they replaced the fallback.
 *
 * It leaves the banner hidden, for the component to decide as it always did,
 * when this browser has an answer, when Do Not Track or Global Privacy Control
 * gives one, when a site switch carries one, when there is a session (the
 * account may answer), and when storage is blocked. A click stores the choice
 * as posthog-js does, so it holds even if the visitor moves on before the page
 * has hydrated. Nothing else is stored, and nothing is sent.
 */
export function earlyConsentScript(sessionCookie: string): string {
  const answeredElsewhere = `(?:^|;\\s*)(?:(?:__Host-)?${CONSENT_CARRY_COOKIE}|${sessionCookie}(?:\\.\\d+)?)=`;
  return `(function(){try{
var d=document,h=d.documentElement,n=navigator,s=localStorage,shown=false,k=${JSON.stringify(ANALYTICS_CONSENT_KEY)},a=${JSON.stringify(CONSENT_UNANSWERED_ATTRIBUTE)};
if(n.doNotTrack==="1"||n.globalPrivacyControl===true||s.getItem(k)!==null||new RegExp(${JSON.stringify(answeredElsewhere)}).test(d.cookie))return;
var c=function(e){var b=e.target.closest&&e.target.closest("[data-consent-choice]");if(!b)return;
var v=b.getAttribute("data-consent-choice");try{s.setItem(k,v==="granted"?"1":"0")}catch(x){return}
w.choice=v;h.removeAttribute(a)};
var w=window.__whkEarlyConsent={choice:null,stop:function(){d.removeEventListener("click",c,true)}};
var show=function(){if(!shown){shown=true;h.setAttribute(a,"")}};
d.addEventListener("click",c,true);void h.offsetHeight;d.fonts.ready.then(show);setTimeout(show,${FONTS_WAIT_MS})
}catch(e){}})();`.replace(/\n/g, "");
}

/** Takes over from the script: what was clicked so far, if anything. */
export function takeEarlyChoice(): ConsentChoice | null {
  const early = (window as Window & { __whkEarlyConsent?: EarlyConsent }).__whkEarlyConsent;
  if (!early) return null;
  early.stop();
  const { choice } = early;
  early.choice = null;
  return choice;
}
