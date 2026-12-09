-- Guard for 20261207100000_normalize_user_emails.
--
-- That migration is already applied in existing databases and must not be
-- edited, but on a database that still holds case-variant duplicates
-- (Foo@x.com and FOO@x.com) it aborts with a raw unique violation and leaves
-- the migration history failed (P3009). This migration deliberately carries an
-- EARLIER timestamp so a fresh `prisma migrate deploy` runs it first:
--   * collisions after lower(btrim(email)) are reported as a readable list and
--     the migration fails without touching any row (nothing is deleted or
--     merged automatically: which account survives is an operator decision);
--   * otherwise every remaining email is normalised, which makes
--     20261207100000 a no-op.
-- Databases that already applied 20261207100000 pick this up as a pending
-- migration; it fails the same readable way if that migration had skipped rows
-- because of collisions.
--
-- Recovery after a reported collision: fix the accounts listed (rename, merge
-- or delete all but one per group), run
--   prisma migrate resolve --rolled-back 20261207095900_guard_user_email_collisions
-- and deploy again.
DO $$
DECLARE
  collisions text;
BEGIN
  SELECT string_agg(
           format('  %s => %s', normalized, accounts),
           E'\n' ORDER BY normalized)
    INTO collisions
  FROM (
    SELECT lower(btrim("email")) AS normalized,
           string_agg(
             format('%s <%s> created %s', "id", "email", "createdAt"),
             '; ' ORDER BY "createdAt", "id") AS accounts
    FROM "User"
    GROUP BY lower(btrim("email"))
    HAVING count(*) > 1
  ) grouped;

  IF collisions IS NOT NULL THEN
    RAISE EXCEPTION E'Cannot normalise user emails: these accounts collide after lower(btrim(email)). Rename, merge or remove all but one account per group, then re-run the migration.\n%', collisions;
  END IF;

  UPDATE "User"
  SET "email" = lower(btrim("email"))
  WHERE "email" <> lower(btrim("email"));
END
$$;
