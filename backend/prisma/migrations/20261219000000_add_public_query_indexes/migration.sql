-- Public list and sitemap query indexes (#671):
--   - GET /api/donations (global verified feed ordered by createdAt DESC, id DESC)
--   - GET /api/creators?sort=newest (ordered by createdAt DESC, id DESC)
--   - GET /sitemap.xml and /sitemap-:page.xml (ordered by updatedAt DESC)

-- CreateIndex
CREATE INDEX "Creator_createdAt_id_idx" ON "Creator"("createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "Creator_updatedAt_idx" ON "Creator"("updatedAt" DESC);

-- CreateIndex
CREATE INDEX "Donation_verified_createdAt_id_idx" ON "Donation"("verified", "createdAt" DESC, "id" DESC);
