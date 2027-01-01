Tests of the issue factory on the published kit, beside today's lifecycle. They
drive the installed `swamp` in scratch repos and talk to a fake Lab, so
`verify-build` does not run them. Run them by hand for every commit that goes to
review:

```
deno test -A extensions/models/issue_factory_e2e/gates.ts
```
