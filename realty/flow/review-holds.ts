/**
 * Requests held for review: a WhatsApp post that lists several clients ("I have 2 clients: 1) buyer, 3 bed house, Maraval ... 2) tenant,
 * 2 bed apartment, Woodbrook ...") is stored as ONE request whose fields mix the clients (the area of one, the type or budget of another),
 * so Auto-Match would score and email an alert for a request nobody made. Until the parser splits such posts, the posts below are held:
 * each still shows on the Desk (marked held), and none is ever emailed.
 *
 * An explicit list, not a guess from the text: a general "looks like several clients" check was measured against the live posts and was
 * too broad to ship as a stopgap (it caught about one post in twenty, some of them ordinary multi-line posts, and a review hold has no
 * release). Add a request id here to hold another post; remove it once the parser fix has split that post.
 *
 * Each id is the request id (requestIdOf of the post's first message id, as shown in the Desk's request link). Portable: no node:*, no next.
 */

/** The stored requests held for review. */
export const REVIEW_HELD_REQUEST_IDS: readonly string[] = [
  "acdf329545a647e3ab0d299a", // 4 clients in one post (posted 3 Dec)
  "a799cb2b400baba4f2cc1ad4", // an apartment for sale and a plot of land in one post
  "c377a89414108fd6cf79c7e4", // one client buying, one renting, in one post
  "485edf4bcb1b24d3e7226cde", // 3 clients in one post
];

/** Whether the request is held for review. A request with no id (an old row) is not. */
export const heldForReview = (requestId: string | null | undefined, held: readonly string[] = REVIEW_HELD_REQUEST_IDS): boolean =>
  requestId != null && held.includes(requestId);
