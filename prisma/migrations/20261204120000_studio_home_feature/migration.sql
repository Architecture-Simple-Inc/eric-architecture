-- A From the Studio video on the home page hero, with the frame it shows.
ALTER TABLE "studio_videos" ADD COLUMN "homeFeaturedAt" TIMESTAMP(3),
ADD COLUMN "homeFrameUrl" TEXT,
ADD COLUMN "homeFrameTime" DOUBLE PRECISION;
