/**
 * Keeps a page's own <title> in front of the layout's metadata one ("Account",
 * "Dashboard"): React puts a newly mounted title first, and each navigation
 * (a request picked, Settings opened) mounts the metadata title again, so this
 * one moves back in front whenever the head changes. Used as a ref.
 */
export function keepTitleFirst(own: HTMLTitleElement | null) {
  if (!own) return;
  const head = own.ownerDocument.head;
  const moveFirst = () => {
    const first = head.querySelector("title");
    if (first && first !== own && own.parentNode === head) head.insertBefore(own, first);
  };
  moveFirst();
  const observer = new MutationObserver(moveFirst);
  observer.observe(head, { childList: true });
  return () => observer.disconnect();
}
