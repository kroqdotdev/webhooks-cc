"use client";

import { useSitePathname } from "@/lib/site-pathname";
import { pageSignupSource, signUpHref } from "@/lib/signup-source";

/** The sign-up link for the page it is on, naming that page as the source. */
export function usePageSignUpHref(redirect?: string): string {
  return signUpHref(pageSignupSource(useSitePathname()), redirect);
}
