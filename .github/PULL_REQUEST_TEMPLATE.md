## Summary

<!-- What does this PR change, and why? -->

## Related issue

<!-- Closes #123 -->

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor
- [ ] Documentation
- [ ] Contract change
- [ ] CI
- [ ] Dependencies

## Areas touched

- [ ] Frontend
- [ ] Backend
- [ ] Contracts
- [ ] Docs

## How was this tested?

<!-- Commands run, manual steps taken, screenshots/recordings for UI changes. -->

## Checklist

- [ ] Tests added/updated for the change
- [ ] `npm run build` / `cargo test` passes locally where relevant
- [ ] Docs updated if behavior or setup changed
- [ ] No secrets or credentials included in the diff
- [ ] No scaffolded example code (e.g. Sentry routes) unintentionally included
- [ ] README Roadmap checklist ticked if a roadmap item shipped

## Repo-specific checks

### Backend / database

- [ ] `backend/prisma/schema.prisma` change: migration added and `npx prisma migrate diff` is clean
- [ ] `backend/.env.example` updated if environment variables changed

### Contracts / deploys

- [ ] Contract address table in README updated if contracts were redeployed

### Frontend / UI

- [ ] `npm run check:i18n` is clean if frontend UI strings changed
- [ ] Screenshot or recording attached for UI/UX changes (mobile if layout changes)

## UI changes (if any)

<!-- Attach screenshot/recording here. Required for any visible UI/UX change. -->
