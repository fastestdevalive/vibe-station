# gitlab — follow-up review on PR #296 (head 78f5c79c)

## Fixed in this round

| Area | Fix |
|---|---|
| Merged/closed MRs | MR query drops `state=opened` (per_page 20, newest first); merged fixture + test |
| Auth | Transient env probe returns Transient; missing glab (ENOENT) is NoCredentials; masked `***` token rejected; `Debug` redacts tokens |
| Cache | GitLab AccountCache never caches Transient (GitHub parity); 401 invalidates the cache |
| Fetch | Bounded concurrency (8), deadline per request (finished results survive); providers polled concurrently in the poller |
| Hosts | `altssh.gitlab.com` canonicalises to `gitlab.com` for credentials/API |
| Config | API base resolved once in `GitLabConfig::api_base_for_host`; `VST_GITLAB_API_BASE` documented as a production override; tests inject config, no EnvGuard/process-env mutation anywhere |
| Messages | One `pr_error_message`/`no_credentials_message` in `vst-scm` used by poller + route; one `From<ScmProviderKind> for ForgeProvider` |
| Doctor | `feature_ok` no longer forced by forge auth; GitLab auth resolves once via a pure `gitlab_auth_check_from_outcome`; host-token setups report Ok; `glab --version` is kill-on-drop |
| Scripts | Tokens only via `gh`/`glab` commands (no credential-file read), stderr included, prefix-tolerant, each token optional, existing `.env` settings preserved, file 0600 from the first byte; `GITLAB_TOKEN` off the `su` command line |
| UI | `prStatusMessage` uses `PrStatus.provider` (MR/PR, self-managed hint); URL forge guessing removed; banner refetches on new `checkedAt`; PrBanner contract comment restored |
| Docs | Plans/PRD/SDLC updated: built design is `ScmProvider::poll` (no `ScmPollAdapter`), old fork commits/PR #3 are not PR #296 ancestors, unverifiable verify claims marked as such |

## Known remaining divergences (accepted, documented)

| Divergence | Why |
|---|---|
| Non-allowlisted self-managed GitLab host classifies `Unknown` (no `unsupported` write), unlike GHE | A host cannot be identified as GitLab without allowlist config; changing this needs a product decision, tracked here |
| GitLab has one env/glab identity, GitHub has multi-account + per-login tokens | `glab` exposes one current account per host; multi-account is a follow-up if a real need appears |
| `VST_GITLAB_API_BASE` override applies to every host | Operator-configured gateway/proxy; the operator is trusted to point it (and per-host tokens) at the right endpoint |
| GitLab 403 is always `Auth`, GitHub inspects GraphQL bodies for visibility | REST has no equivalent per-alias visibility signal; 404 already covers not-visible |

## Astra re-review round (same day, head after `0d439503`)

Residuals found by the Astra static re-review and fixed: host-pinned
credential selection in the sync script (`--hostname`, success-gated,
any-length mask rejection, failure-safe `.env` replacement, previous token
kept when a forge CLI is unavailable); response-body read under the same
deadline; non-empty all-malformed MR page is Transient (never erases a
known MR); hosts fetched concurrently; self-managed 401 no longer evicts
the public account cache; indeterminate `glab` failures are Transient
(only a clean signed-out message is NoCredentials) and the glab child no
longer inherits forge env tokens; Doctor's host-token Ok requires an
allowlisted host; banner retains last-known on a rejected refresh.
Qualified claims: global API override is operator-trusted routing (a
gateway must route by credential/host out-of-band); a 403 remains a coarse
REST classification, not proof of a specific token defect.

Round 4 (Astra): the global request cap now WAITS for a permit until the
deadline instead of dropping the ninth lookup; the banner is keyed to the
actual checked-out branch (ToolPanel -> VcsPanel -> VcsCommitList ->
VcsPrSlot), not only poller metadata; host-token keys are canonicalised
on insertion (last wins); the glab token parser accepts only the exact
`Token:` / `Token found:` markers. Remaining documented residuals:
credential resolution still precedes host fetches (cached/mutex-guarded),
typed non-PR client results still resolve to null in the web client.
