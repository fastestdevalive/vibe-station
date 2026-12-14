/**
 * Everything the UI says differently per forge. A new forge is one row here;
 * the `Record` type makes the compiler ask for it.
 */
import type { ForgeProvider } from "@/api/types";

export interface ForgeMeta {
  name: string;
  short: "PR" | "MR";
  long: "pull request" | "merge request";
  noCredentials: string;
  tokenRejected: string;
}

export const FORGES: Record<ForgeProvider, ForgeMeta> = {
  github: {
    name: "GitHub",
    short: "PR",
    long: "pull request",
    noCredentials: "No GitHub credentials — run gh auth login",
    tokenRejected: "GitHub token can't access this repo",
  },
  gitlab: {
    name: "GitLab",
    short: "MR",
    long: "merge request",
    noCredentials:
      "No GitLab credentials — run glab auth login, or set VST_GITLAB_HOST_TOKENS for a self-managed host",
    tokenRejected: "GitLab token was rejected or can't access this repo",
  },
};

/** For statuses with no provider (older rows) or one this build doesn't know. */
const UNKNOWN_FORGE: ForgeMeta = {
  name: "your forge",
  short: "PR",
  long: "pull request",
  noCredentials: "No forge credentials — run gh auth login or glab auth login",
  tokenRejected: "Forge token can't access this repo",
};

export function isForgeProvider(provider: string | undefined): provider is ForgeProvider {
  return provider !== undefined && Object.prototype.hasOwnProperty.call(FORGES, provider);
}

export function forgeMeta(provider: ForgeProvider | undefined): ForgeMeta {
  return isForgeProvider(provider) ? FORGES[provider] : UNKNOWN_FORGE;
}

/** Guess the forge from a PR/MR URL, for responses without a provider. */
export function forgeFromUrl(url: string): ForgeProvider {
  return url.includes("/-/merge_requests/") ? "gitlab" : "github";
}
