## What changed and why

<!-- One or two sentences. Link the plan doc or issue if there is one. -->

## How it was tested

- [ ] `npm run lint`, `npm run typecheck` and `npm test` pass (CI runs them too)
- [ ] Checked in the browser on a preview deploy (for UI changes)
- [ ] `npm run test:rls` against staging (for migrations or RLS changes)

## Security checklist (Secure Coding Standard)

Tick what applies, or write "n/a".

- [ ] **Auth / permissions:** every new server action or route checks the role on the server (`requireAdminOrAbove` / `requireSuperadmin` / RLS), not only in the UI
- [ ] **Object access:** ids from the client are checked against what this user may see (no IDOR)
- [ ] **Input:** new inputs are validated on the server (zod schema, length caps, id-list caps)
- [ ] **Database:** new tables have RLS on, policies scoped, and no blanket UPDATE on protected columns
- [ ] **Errors:** the user sees plain English (`serverErrorMessage` / `toastError`), never raw database text
- [ ] **Secrets:** no keys, tokens or passwords in code, logs or responses
- [ ] **Files:** uploads checked for type (extension + content) and size on the server
- [ ] **Logging:** admin actions call `recordAdminAudit`
- [ ] **Dependencies:** new packages are maintained and `npm audit` is clean
