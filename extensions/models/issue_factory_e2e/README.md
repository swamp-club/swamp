Tests of the issue factory on the published kit, beside today's lifecycle. They
drive the installed `swamp` in scratch repos. Each side talks to a fake Lab of
its own and a fake `gh`, and every call must be the same, so `verify-build` does
not run them. Run them by hand for every commit that goes to review. All groups
run at once, which takes about a minute and a half and most of a machine:

```
deno run -A extensions/models/issue_factory_e2e/run.ts
```

One group alone:

```
deno test -A --filter "a rule is gone" extensions/models/issue_factory_e2e/gates.ts
```

Run either lifecycle in a scratch repo only through this harness. On their own
they use the sign-in of the machine, so a `start` would write to the real issue
of that number in the Lab. In the harness's copy of the code no call leaves this
machine, and a file that may find the real Lab in a new way stops the run.
