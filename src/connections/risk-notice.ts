/**
 * The notice a user accepts before any AI client may use a tool for them.
 * Held here, not in the frontend, so the version that gates tool calls and the
 * text the user read are the same thing. A change in substance gets a new
 * version: every user then accepts again before the next tool call.
 */
export const RISK_NOTICE = {
  version: 2,
  paragraphs: [
    "A connected AI agent acts with your rights: whatever it is allowed to do, it does as you, on your own data and on what others share with you.",
    "AI agents make mistakes. They can misread a request, pick the wrong item or change more than you meant.",
    "An agent can be manipulated by content it reads (prompt injection), including text other people wrote in trips or items they share with you. Treat its actions as suggestions you check, not as decisions.",
    "Actions that can't be undone, like deleting, wait for your OK: you see the real item on an approval page and approve or deny it there, or with the buttons of the phone push if you use ntfy. Anyone who can read your phone's notifications can use those buttons too. Approve only what you asked for.",
    "An agent that also controls your web browser has your whole logged-in session and is outside the limits set on this page; it could even press Approve itself.",
    "Each new AI client has to be confirmed here before it can act. A connection lasts up to 30 days unless you disconnect it; disconnecting stops it at once and cancels what it is waiting for.",
  ],
} as const;
