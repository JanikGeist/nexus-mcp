/** Host of an AI client's id (its metadata document URL), e.g. `claude.ai`: what the user recognises. */
export function hostOf(clientId: string): string {
  try {
    return new URL(clientId).host || clientId;
  } catch {
    return clientId;
  }
}
