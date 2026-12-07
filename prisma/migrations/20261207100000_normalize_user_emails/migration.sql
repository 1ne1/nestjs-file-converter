-- Emails are now stored trimmed and lower-cased. Normalise existing rows,
-- skipping any row whose normalised form would collide with another account.
UPDATE "User" u
SET "email" = lower(btrim(u."email"))
WHERE u."email" <> lower(btrim(u."email"))
  AND NOT EXISTS (
    SELECT 1 FROM "User" o
    WHERE o."email" = lower(btrim(u."email")) AND o."id" <> u."id"
  );
