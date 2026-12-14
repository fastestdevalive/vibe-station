import { describe, expect, it } from "vitest";
import type { ForgeProvider } from "@/api/types";
import { FORGES, forgeFromUrl, forgeMeta } from "./forge";

const unknown = {
  name: "your forge",
  short: "PR",
  long: "pull request",
  noCredentials: "No forge credentials — run gh auth login or glab auth login",
  tokenRejected: "Forge token can't access this repo",
};

describe("forge table", () => {
  it("has the GitHub copy", () => {
    expect(FORGES.github).toEqual({
      name: "GitHub",
      short: "PR",
      long: "pull request",
      noCredentials: "No GitHub credentials — run gh auth login",
      tokenRejected: "GitHub token can't access this repo",
    });
  });

  it("has the GitLab copy", () => {
    expect(FORGES.gitlab).toEqual({
      name: "GitLab",
      short: "MR",
      long: "merge request",
      noCredentials:
        "No GitLab credentials — run glab auth login, or set VST_GITLAB_HOST_TOKENS for a self-managed host",
      tokenRejected: "GitLab token was rejected or can't access this repo",
    });
  });

  it("falls back for an absent or unrecognised provider", () => {
    expect(forgeMeta(undefined)).toEqual(unknown);
    expect(forgeMeta("bitbucket" as ForgeProvider)).toEqual(unknown);
    expect(forgeMeta("toString" as ForgeProvider)).toEqual(unknown);
    expect(forgeMeta("gitlab")).toBe(FORGES.gitlab);
  });

  it("guesses the forge from the URL", () => {
    expect(forgeFromUrl("https://gitlab.example.test/a/b/-/merge_requests/3")).toBe("gitlab");
    expect(forgeFromUrl("https://github.com/a/b/pull/3")).toBe("github");
  });
});
