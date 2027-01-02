# Verification Flow

Read this after the code is written. The verification loop runs the same checks
as CI as host workflows **before** opening a PR. The code conformance review
comes after it, against the verified commit.

Read `agent-constraints/verification-conventions.md` for repo-specific workflow
configuration.

## 1. Start Verification

Transition the lifecycle to the `verifying` phase:

```
swamp behavior run @swamp/factory/item swamp_verify issue-<N> \
  --input commit=$(git rev-parse HEAD) \
  --input branch=$(git branch --show-current)
```

## 2. Run Verification

Launch build verification and agent reviews in parallel.

**Build** (host workflow):

```
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-build \
  --input commit=$(git rev-parse HEAD) \
  --input branch=$(git branch --show-current)
```

**Reviews** (host workflow):

```
SWAMP_WORKFLOWS_DIR=verification swamp workflow run verify-reviews \
  --input commit=$(git rev-parse HEAD) \
  --input branch=$(git branch --show-current)
```

Reviews run on the host (not in a container) as a swamp workflow that invokes
`claude -p` for each review type. The workflow handles change detection, guards,
parallel execution, and result collection. See
`agent-constraints/verification-conventions.md` for details.

Both workflows run on the host. `SWAMP_WORKFLOWS_DIR=verification` tells swamp
to look for workflow files in the `verification/` directory.

Reviews run `claude -p` on your claude.ai login (or an authenticated Codex CLI
with `reviewer=codex`). `ANTHROPIC_API_KEY` is for CI only: keep it out of
`~/.config/swamp/verify.env`, which needs only `TESSL_TOKEN`. A sourced key
replaces the login and a stale one fails every review — see Authentication in
`agent-constraints/verification-conventions.md`. Without either login, skip
reviews — build verification still works independently.

## 3. Read the Attestation

The workflow produces a verification attestation on completion (pass or fail).
Look for the attestation in the workflow output — it shows a checklist of every
step with pass/fail status.

If any step failed, the attestation includes retrieval commands to get the full
output:

```
swamp data query 'workflowRunId == "<run-id>" && jobName == "<job>" && stepName == "<step>" && name == "<data-name>" && version >= 0' --select content
```

## 4. Handle the Result

### All steps passed

**Only proceed when `gate.allPassed` is true — every non-skipped step must have
succeeded.** A partial pass is NOT a pass. If any step failed, go to "Any step
failed" below.

1. **Build a fresh attestation from the actual run data.** Query
   `workflow history get <run-id> --json` for both workflows, extract real step
   durations and statuses, and recompute `configIntegrity` checksums from the
   files at the verified commit (`sha256sum`). **NEVER reuse or edit a previous
   attestation** — swapping the commit SHA or run IDs in an old attestation is a
   trust chain violation. See `agent-constraints/verification-conventions.md`
   for the full schema.

2. Call `verification_passed` with the attestation data. The commit must be the
   one `verify` started on — a different commit is refused:

   ```
   swamp behavior run @swamp/factory/item swamp_verification_passed issue-<N> \
     --input workflowRunId=<run-id> \
     --input commit=<SHA> \
     --input branch=<branch> \
     --input steps='[{"job":"static-analysis","step":"lint","model":"build-lint","status":"succeeded"}, ...]'
   ```

   Populate the `steps` array from the attestation output. Include every step
   with its actual status (succeeded, failed, or skipped).

3. **Run the code conformance review of the verified commit.** Read
   [code-conformance-review.md](code-conformance-review.md) and record the
   review, then justify every deviation. The review records deviations; it never
   changes code. If you decide to change code rather than justify a deviation,
   that is a new commit: record `verification_failed` and return to "1. Start
   Verification" to `verify` the new commit. `post_attestation` and `link_pr`
   refuse until the verified commit has a fully justified review.

4. **Present the full verification checklist to the user and wait for their
   confirmation to proceed.** The checklist must show every step from both the
   build and review workflows — status, model, duration, and for reviews the
   VERDICT and finding count. End it with the attestation's `affectedCommands`:
   scope, the command names, and the startup-path warning if set. Include the
   workflow run file paths so the user can inspect the raw data. See
   `agent-constraints/verification-conventions.md` for the checklist format.

   **Stop here and wait.** Do NOT post the attestation or open a PR until the
   user has seen the checklist and explicitly said they are ready to open the
   PR.

5. **After the user confirms**, post the attestation to swamp-club using the
   lifecycle's `post_attestation` method. The user's confirmation is what
   triggers the attestation push. Do not post it automatically after
   verification passes — the user decides when to ship.

   Write the attestation JSON to a file first, then pass it as a stringified
   JSON value:

   ```
   swamp behavior run @swamp/factory/item swamp_post_attestation issue-<N> \
     --input attestation="$(cat <path-to-attestation.json>)" \
     --repo-dir <repo-root>
   ```

   The `attestation` input must be the full attestation JSON as a single string
   — use `$(cat file)` to inline it from the file you wrote in step 1.

   The method posts the attestation to swamp-club using the CLI's existing auth
   credentials. It throws on failure — if it fails, fix the auth or connectivity
   issue and retry.

   `post_attestation` refuses an attestation whose commit is not the one the
   conformance review covers.

   **Do NOT proceed until `post_attestation` succeeds.** The CI
   `validate-attestation` check will fail if no attestation exists for the
   commit.

   **NEVER amend, rebase, or modify the commit after posting the attestation.**
   The attestation is bound to a specific commit SHA. If you amend the commit
   (e.g., to add a co-author, fix a typo, or reword the message), the SHA
   changes and the attestation becomes invalid — CI will report a commit
   mismatch. If you need to change the commit after posting, you must re-run
   verification on the new SHA and post a new attestation.

6. **Only after `post_attestation` succeeds**, proceed to open a PR — read the
   "Create a PR" section in [implementation.md](implementation.md). If you
   skipped the `post_attestation` step, implementation.md will send you back
   here.

### Any step failed

Call `verification_failed` with the failure details:

```
swamp behavior run @swamp/factory/item swamp_verification_failed issue-<N> \
  --input workflowRunId=<run-id> \
  --input commit=<SHA> \
  --input branch=<branch> \
  --input failureReason="<summary of failures>"
```

This transitions back to `implementing`. Fix the failing code:

- **Build failures** (lint, fmt, test, compile): fix the code directly
- **Review failures**: read the findings, address blocking issues

After fixing, return to step 1 and re-verify. Repeat until all steps pass.

## 5. Do NOT Open a PR Without Verification and Attestation

The `link_pr` method requires a passing verification result. If you skip
verification and try to link a PR directly, it will be missing the
`swampVerificationResult` data that the lifecycle checks for.

**Three hard gates before a PR opens:**

1. **Verification passes** — `gate.allPassed` is true
2. **Conformance review justified** — the verified commit has a code conformance
   review with every deviation justified; `post_attestation` and `link_pr`
   refuse without it
3. **Attestation posted** — the attestation JSON for the reviewed commit has
   been successfully stored in swamp-club via `POST /api/v1/admin/attestations`

If any gate fails, do NOT open a PR. The CI `validate-attestation` job reads the
attestation from swamp-club and validates commit match, config integrity, and
freshness. A missing attestation will be flagged.

The loop is: implement → verify → fix → re-verify → verification_passed →
conformance review → justify deviations → present checklist → user confirms →
post attestation → PR. A code change at any point after `verification_passed`
goes back through `verification_failed` and is verified and reviewed again.
